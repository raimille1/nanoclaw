import fs from 'fs';
import https from 'https';
import { Api, Bot, InputFile } from 'grammy';

import { ASSISTANT_NAME, TRIGGER_PATTERN } from '../config.js';
import { readEnvFile } from '../env.js';
import { resolveGroupFolderPath } from '../group-folder.js';
import { processImage } from '../image.js';
import { logger } from '../logger.js';
import { registerChannel, ChannelOpts } from './registry.js';
import {
  Channel,
  OnChatMetadata,
  OnInboundMessage,
  RegisteredGroup,
} from '../types.js';

function downloadHttps(url: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    https
      .get(url, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => resolve(Buffer.concat(chunks)));
        res.on('error', reject);
      })
      .on('error', reject);
  });
}

const MAX_VIDEO_BYTES = 50 * 1024 * 1024;

export interface TelegramChannelOpts {
  onMessage: OnInboundMessage;
  onChatMetadata: OnChatMetadata;
  registeredGroups: () => Record<string, RegisteredGroup>;
}

/**
 * Send a message with Telegram Markdown parse mode, falling back to plain text.
 * Claude's output naturally matches Telegram's Markdown v1 format:
 *   *bold*, _italic_, `code`, ```code blocks```, [links](url)
 */
async function sendTelegramMessage(
  api: { sendMessage: Api['sendMessage'] },
  chatId: string | number,
  text: string,
  options: { message_thread_id?: number } = {},
): Promise<void> {
  try {
    await api.sendMessage(chatId, text, {
      ...options,
      parse_mode: 'Markdown',
    });
  } catch (err) {
    // Fallback: send as plain text if Markdown parsing fails
    logger.debug({ err }, 'Markdown send failed, falling back to plain text');
    await api.sendMessage(chatId, text, options);
  }
}

export class TelegramChannel implements Channel {
  name = 'telegram';

  private bot: Bot | null = null;
  private opts: TelegramChannelOpts;
  private botToken: string;

  constructor(botToken: string, opts: TelegramChannelOpts) {
    this.botToken = botToken;
    this.opts = opts;
  }

  async connect(): Promise<void> {
    this.bot = new Bot(this.botToken, {
      client: {
        baseFetchConfig: { agent: https.globalAgent, compress: true },
      },
    });

    // Command to get chat ID (useful for registration)
    this.bot.command('chatid', (ctx) => {
      const chatId = ctx.chat.id;
      const chatType = ctx.chat.type;
      const chatName =
        chatType === 'private'
          ? ctx.from?.first_name || 'Private'
          : (ctx.chat as any).title || 'Unknown';

      ctx.reply(
        `Chat ID: \`tg:${chatId}\`\nName: ${chatName}\nType: ${chatType}`,
        { parse_mode: 'Markdown' },
      );
    });

    // Command to check bot status
    this.bot.command('ping', (ctx) => {
      ctx.reply(`${ASSISTANT_NAME} is online.`);
    });

    // Telegram bot commands handled above — skip them in the general handler
    // so they don't also get stored as messages. All other /commands flow through.
    const TELEGRAM_BOT_COMMANDS = new Set(['chatid', 'ping']);

    this.bot.on('message:text', async (ctx) => {
      if (ctx.message.text.startsWith('/')) {
        const cmd = ctx.message.text.slice(1).split(/[\s@]/)[0].toLowerCase();
        if (TELEGRAM_BOT_COMMANDS.has(cmd)) return;
      }

      const chatJid = `tg:${ctx.chat.id}`;
      let content = ctx.message.text;
      const timestamp = new Date(ctx.message.date * 1000).toISOString();
      const senderName =
        ctx.from?.first_name ||
        ctx.from?.username ||
        ctx.from?.id.toString() ||
        'Unknown';
      const sender = ctx.from?.id.toString() || '';
      const msgId = ctx.message.message_id.toString();
      const threadId = ctx.message.message_thread_id;

      // Determine chat name
      const chatName =
        ctx.chat.type === 'private'
          ? senderName
          : (ctx.chat as any).title || chatJid;

      // Translate Telegram @bot_username mentions into TRIGGER_PATTERN format.
      // Telegram @mentions (e.g., @andy_ai_bot) won't match TRIGGER_PATTERN
      // (e.g., ^@Andy\b), so we prepend the trigger when the bot is @mentioned.
      const botUsername = ctx.me?.username?.toLowerCase();
      if (botUsername) {
        const entities = ctx.message.entities || [];
        const isBotMentioned = entities.some((entity) => {
          if (entity.type === 'mention') {
            const mentionText = content
              .substring(entity.offset, entity.offset + entity.length)
              .toLowerCase();
            return mentionText === `@${botUsername}`;
          }
          return false;
        });
        if (isBotMentioned && !TRIGGER_PATTERN.test(content)) {
          content = `@${ASSISTANT_NAME} ${content}`;
        }
      }

      // Store chat metadata for discovery
      const isGroup =
        ctx.chat.type === 'group' || ctx.chat.type === 'supergroup';
      this.opts.onChatMetadata(
        chatJid,
        timestamp,
        chatName,
        'telegram',
        isGroup,
      );

      // Only deliver full message for registered groups
      const group = this.opts.registeredGroups()[chatJid];
      if (!group) {
        logger.debug(
          { chatJid, chatName },
          'Message from unregistered Telegram chat',
        );
        return;
      }

      // Tag video URLs so the agent knows it can call watch_video.
      const { extractVideoLinks } = await import('../video.js');
      const videoLinks = extractVideoLinks(content);
      if (videoLinks.length > 0) {
        const tags = videoLinks
          .map((u) => `[Video link: ${u} — use watch_video tool to analyze]`)
          .join('\n');
        content = `${content}\n${tags}`;
      }

      // Deliver message — startMessageLoop() will pick it up
      this.opts.onMessage(chatJid, {
        id: msgId,
        chat_jid: chatJid,
        sender,
        sender_name: senderName,
        content,
        timestamp,
        is_from_me: false,
        thread_id: threadId ? threadId.toString() : undefined,
      });

      logger.info(
        { chatJid, chatName, sender: senderName },
        'Telegram message stored',
      );
    });

    // Handle non-text messages with placeholders so the agent knows something was sent
    const storeNonText = (ctx: any, placeholder: string) => {
      const chatJid = `tg:${ctx.chat.id}`;
      const group = this.opts.registeredGroups()[chatJid];
      if (!group) return;

      const timestamp = new Date(ctx.message.date * 1000).toISOString();
      const senderName =
        ctx.from?.first_name ||
        ctx.from?.username ||
        ctx.from?.id?.toString() ||
        'Unknown';
      const caption = ctx.message.caption ? ` ${ctx.message.caption}` : '';

      const isGroup =
        ctx.chat.type === 'group' || ctx.chat.type === 'supergroup';
      this.opts.onChatMetadata(
        chatJid,
        timestamp,
        undefined,
        'telegram',
        isGroup,
      );
      this.opts.onMessage(chatJid, {
        id: ctx.message.message_id.toString(),
        chat_jid: chatJid,
        sender: ctx.from?.id?.toString() || '',
        sender_name: senderName,
        content: `${placeholder}${caption}`,
        timestamp,
        is_from_me: false,
      });
    };

    this.bot.on('message:photo', async (ctx) => {
      const chatJid = `tg:${ctx.chat.id}`;
      const group = this.opts.registeredGroups()[chatJid];
      if (!group) return;

      const timestamp = new Date(ctx.message.date * 1000).toISOString();
      const senderName =
        ctx.from?.first_name ||
        ctx.from?.username ||
        ctx.from?.id?.toString() ||
        'Unknown';
      const captionText = ctx.message.caption || '';
      const isGroup =
        ctx.chat.type === 'group' || ctx.chat.type === 'supergroup';

      this.opts.onChatMetadata(
        chatJid,
        timestamp,
        undefined,
        'telegram',
        isGroup,
      );

      // Pick the highest-resolution photo size
      const photos = ctx.message.photo;
      const largest = photos[photos.length - 1];
      let content = captionText ? `[Photo] ${captionText}` : '[Photo]';

      try {
        const file = await this.bot!.api.getFile(largest.file_id);
        if (file.file_path) {
          const url = `https://api.telegram.org/file/bot${this.botToken}/${file.file_path}`;
          const buffer = await downloadHttps(url);
          const groupDir = resolveGroupFolderPath(group.folder);
          const processed = await processImage(buffer, groupDir, captionText);
          if (processed) {
            content = processed.content;
            logger.info(
              { chatJid, path: processed.relativePath },
              'Telegram photo processed',
            );
          }
        }
      } catch (err) {
        logger.warn(
          { chatJid, err },
          'Telegram photo download failed, using placeholder',
        );
      }

      this.opts.onMessage(chatJid, {
        id: ctx.message.message_id.toString(),
        chat_jid: chatJid,
        sender: ctx.from?.id?.toString() || '',
        sender_name: senderName,
        content,
        timestamp,
        is_from_me: false,
      });
    });

    const handleVideo = async (
      ctx: any,
      fileId: string,
      fileSize: number | undefined,
      ext: string,
      label: string,
    ) => {
      const chatJid = `tg:${ctx.chat.id}`;
      const group = this.opts.registeredGroups()[chatJid];
      if (!group) return;

      const timestamp = new Date(ctx.message.date * 1000).toISOString();
      const senderName =
        ctx.from?.first_name ||
        ctx.from?.username ||
        ctx.from?.id?.toString() ||
        'Unknown';
      const captionText = ctx.message.caption || '';
      const isGroup =
        ctx.chat.type === 'group' || ctx.chat.type === 'supergroup';

      this.opts.onChatMetadata(
        chatJid,
        timestamp,
        undefined,
        'telegram',
        isGroup,
      );

      const baseMessage = {
        id: ctx.message.message_id.toString(),
        chat_jid: chatJid,
        sender: ctx.from?.id?.toString() || '',
        sender_name: senderName,
        timestamp,
        is_from_me: false,
      };

      // Reject oversize before downloading
      if (fileSize && fileSize > MAX_VIDEO_BYTES) {
        this.opts.onMessage(chatJid, {
          ...baseMessage,
          content: `[${label}: too large — max 50MB/10min]${captionText ? ' ' + captionText : ''}`,
        });
        return;
      }

      let content = `[${label}]${captionText ? ' ' + captionText : ''}`;
      try {
        const file = await this.bot!.api.getFile(fileId);
        if (file.file_path) {
          const url = `https://api.telegram.org/file/bot${this.botToken}/${file.file_path}`;
          const buffer = await downloadHttps(url);
          const groupDir = resolveGroupFolderPath(group.folder);
          const { processVideo } = await import('../video.js');
          const processed = await processVideo(
            buffer,
            groupDir,
            captionText,
            ext,
          );
          if (processed) {
            content = processed.content;
            logger.info(
              { chatJid, path: processed.relativePath },
              `Telegram ${label.toLowerCase()} processed`,
            );
          }
        }
      } catch (err) {
        logger.warn(
          { chatJid, err },
          `Telegram ${label.toLowerCase()} processing failed, using placeholder`,
        );
      }

      this.opts.onMessage(chatJid, { ...baseMessage, content });
    };

    this.bot.on('message:video', (ctx) =>
      handleVideo(
        ctx,
        ctx.message.video.file_id,
        ctx.message.video.file_size,
        ctx.message.video.mime_type?.split('/')[1] || 'mp4',
        'Video',
      ),
    );
    this.bot.on('message:video_note', (ctx) =>
      handleVideo(
        ctx,
        ctx.message.video_note.file_id,
        ctx.message.video_note.file_size,
        'mp4',
        'Video note',
      ),
    );
    this.bot.on('message:animation', (ctx) =>
      handleVideo(
        ctx,
        ctx.message.animation.file_id,
        ctx.message.animation.file_size,
        ctx.message.animation.mime_type?.split('/')[1] || 'mp4',
        'Animation',
      ),
    );

    // Voice and audio: download, save, and transcribe via global audio module
    const handleAudio = async (ctx: any, fileId: string, ext: string) => {
      const chatJid = `tg:${ctx.chat.id}`;
      const group = this.opts.registeredGroups()[chatJid];
      if (!group) return;

      const timestamp = new Date(ctx.message.date * 1000).toISOString();
      const senderName =
        ctx.from?.first_name ||
        ctx.from?.username ||
        ctx.from?.id?.toString() ||
        'Unknown';
      const caption = ctx.message.caption ? ` ${ctx.message.caption}` : '';
      const isGroup =
        ctx.chat.type === 'group' || ctx.chat.type === 'supergroup';

      this.opts.onChatMetadata(
        chatJid,
        timestamp,
        undefined,
        'telegram',
        isGroup,
      );

      let content = '[Voice message]';
      try {
        const file = await this.bot!.api.getFile(fileId);
        if (file.file_path) {
          const url = `https://api.telegram.org/file/bot${this.botToken}/${file.file_path}`;
          const buffer = await downloadHttps(url);
          const groupDir = resolveGroupFolderPath(group.folder);
          const { processAudio } = await import('../audio.js');
          const processed = await processAudio(buffer, groupDir, ext);
          if (processed) {
            content = processed.content;
            logger.info(
              { chatJid, path: processed.relativePath },
              'Telegram audio processed',
            );
          }
        }
      } catch (err) {
        logger.warn(
          { chatJid, err },
          'Telegram audio download failed, using placeholder',
        );
      }

      this.opts.onMessage(chatJid, {
        id: ctx.message.message_id.toString(),
        chat_jid: chatJid,
        sender: ctx.from?.id?.toString() || '',
        sender_name: senderName,
        content: `${content}${caption}`,
        timestamp,
        is_from_me: false,
      });
    };

    this.bot.on('message:voice', (ctx) =>
      handleAudio(ctx, ctx.message.voice.file_id, 'ogg'),
    );
    this.bot.on('message:audio', (ctx) =>
      handleAudio(
        ctx,
        ctx.message.audio.file_id,
        ctx.message.audio.mime_type?.split('/')[1] || 'mp3',
      ),
    );
    this.bot.on('message:document', async (ctx) => {
      const chatJid = `tg:${ctx.chat.id}`;
      const group = this.opts.registeredGroups()[chatJid];
      if (!group) return;

      const doc = ctx.message.document;
      const name = doc?.file_name || 'file';
      const mimeType = doc?.mime_type || '';
      const timestamp = new Date(ctx.message.date * 1000).toISOString();
      const senderName =
        ctx.from?.first_name ||
        ctx.from?.username ||
        ctx.from?.id?.toString() ||
        'Unknown';
      const caption = ctx.message.caption ? ` ${ctx.message.caption}` : '';
      const isGroup =
        ctx.chat.type === 'group' || ctx.chat.type === 'supergroup';

      this.opts.onChatMetadata(
        chatJid,
        timestamp,
        undefined,
        'telegram',
        isGroup,
      );

      const isPdf =
        mimeType === 'application/pdf' || name.toLowerCase().endsWith('.pdf');
      const isImage = mimeType.startsWith('image/');
      const { isTextFile } = await import('../document.js');
      const isText = mimeType.startsWith('text/') || isTextFile(name);

      // Try to download and process PDFs, images, and text files
      if (doc?.file_id && (isPdf || isImage || isText)) {
        try {
          const file = await this.bot!.api.getFile(doc.file_id);
          if (file.file_path) {
            const url = `https://api.telegram.org/file/bot${this.botToken}/${file.file_path}`;
            const buffer = await downloadHttps(url);
            const groupDir = resolveGroupFolderPath(group.folder);

            if (isImage) {
              const processed = await processImage(
                buffer,
                groupDir,
                caption.trim(),
              );
              if (processed) {
                this.opts.onMessage(chatJid, {
                  id: ctx.message.message_id.toString(),
                  chat_jid: chatJid,
                  sender: ctx.from?.id?.toString() || '',
                  sender_name: senderName,
                  content: processed.content,
                  timestamp,
                  is_from_me: false,
                });
                logger.info(
                  { chatJid, path: processed.relativePath },
                  'Telegram document image processed',
                );
                return;
              }
            }

            if (isPdf) {
              const { processDocument } = await import('../document.js');
              const result = await processDocument(buffer, name, groupDir);
              if (result) {
                this.opts.onMessage(chatJid, {
                  id: ctx.message.message_id.toString(),
                  chat_jid: chatJid,
                  sender: ctx.from?.id?.toString() || '',
                  sender_name: senderName,
                  content: `${result.content}${caption}`,
                  timestamp,
                  is_from_me: false,
                });
                logger.info(
                  { chatJid, path: result.relativePath },
                  'Telegram PDF processed',
                );
                return;
              }
            }

            if (isText) {
              const { processTextFile } = await import('../document.js');
              const result = await processTextFile(buffer, name, groupDir);
              if (result) {
                this.opts.onMessage(chatJid, {
                  id: ctx.message.message_id.toString(),
                  chat_jid: chatJid,
                  sender: ctx.from?.id?.toString() || '',
                  sender_name: senderName,
                  content: `${result.content}${caption}`,
                  timestamp,
                  is_from_me: false,
                });
                logger.info(
                  { chatJid, path: result.relativePath },
                  'Telegram text file processed',
                );
                return;
              }
            }
          }
        } catch (err) {
          logger.warn(
            { chatJid, name, err },
            'Telegram document processing failed, using placeholder',
          );
        }
      }

      // Fallback: store as placeholder
      this.opts.onMessage(chatJid, {
        id: ctx.message.message_id.toString(),
        chat_jid: chatJid,
        sender: ctx.from?.id?.toString() || '',
        sender_name: senderName,
        content: `[Document: ${name}]${caption}`,
        timestamp,
        is_from_me: false,
      });
    });
    this.bot.on('message:sticker', (ctx) => {
      const emoji = ctx.message.sticker?.emoji || '';
      storeNonText(ctx, `[Sticker ${emoji}]`);
    });
    this.bot.on('message:location', (ctx) => storeNonText(ctx, '[Location]'));
    this.bot.on('message:contact', (ctx) => storeNonText(ctx, '[Contact]'));

    // Handle errors gracefully
    this.bot.catch((err) => {
      logger.error({ err: err.message }, 'Telegram bot error');
    });

    // Start polling — returns a Promise that resolves when started
    return new Promise<void>((resolve) => {
      this.bot!.start({
        onStart: (botInfo) => {
          logger.info(
            { username: botInfo.username, id: botInfo.id },
            'Telegram bot connected',
          );
          console.log(`\n  Telegram bot: @${botInfo.username}`);
          console.log(
            `  Send /chatid to the bot to get a chat's registration ID\n`,
          );
          resolve();
        },
      });
    });
  }

  async sendMessage(
    jid: string,
    text: string,
    threadId?: string,
  ): Promise<void> {
    if (!this.bot) {
      logger.warn('Telegram bot not initialized');
      return;
    }

    try {
      const numericId = jid.replace(/^tg:/, '');
      const options = threadId
        ? { message_thread_id: parseInt(threadId, 10) }
        : {};

      // Telegram has a 4096 character limit per message — split if needed
      const MAX_LENGTH = 4096;
      if (text.length <= MAX_LENGTH) {
        await sendTelegramMessage(this.bot.api, numericId, text, options);
      } else {
        for (let i = 0; i < text.length; i += MAX_LENGTH) {
          await sendTelegramMessage(
            this.bot.api,
            numericId,
            text.slice(i, i + MAX_LENGTH),
            options,
          );
        }
      }
      logger.info(
        { jid, length: text.length, threadId },
        'Telegram message sent',
      );
    } catch (err) {
      logger.error({ jid, err }, 'Failed to send Telegram message');
    }
  }

  isConnected(): boolean {
    return this.bot !== null;
  }

  async sendImage(
    jid: string,
    filePath: string,
    caption?: string,
    threadId?: string,
  ): Promise<void> {
    if (!this.bot) {
      logger.warn('Telegram bot not initialized');
      return;
    }
    try {
      const numericId = jid.replace(/^tg:/, '');
      const options: Record<string, unknown> = {};
      if (threadId) options.message_thread_id = parseInt(threadId, 10);
      if (caption) options.caption = caption;
      await this.bot.api.sendPhoto(
        numericId,
        new InputFile(fs.createReadStream(filePath)),
        options,
      );
      logger.info({ jid, filePath }, 'Telegram image sent');
    } catch (err) {
      logger.error({ jid, filePath, err }, 'Failed to send Telegram image');
    }
  }

  async sendAudio(
    jid: string,
    filePath: string,
    caption?: string,
    threadId?: string,
  ): Promise<void> {
    if (!this.bot) {
      logger.warn('Telegram bot not initialized');
      return;
    }
    try {
      const numericId = jid.replace(/^tg:/, '');
      const options: Record<string, unknown> = {};
      if (threadId) options.message_thread_id = parseInt(threadId, 10);
      if (caption) options.caption = caption;
      await this.bot.api.sendVoice(
        numericId,
        new InputFile(fs.createReadStream(filePath)),
        options,
      );
      logger.info({ jid, filePath }, 'Telegram audio sent');
    } catch (err) {
      logger.error({ jid, filePath, err }, 'Failed to send Telegram audio');
    }
  }

  async sendDocument(
    jid: string,
    filePath: string,
    caption?: string,
    threadId?: string,
  ): Promise<void> {
    if (!this.bot) {
      logger.warn('Telegram bot not initialized');
      return;
    }
    try {
      const numericId = jid.replace(/^tg:/, '');
      const options: Record<string, unknown> = {};
      if (threadId) options.message_thread_id = parseInt(threadId, 10);
      if (caption) options.caption = caption;
      await this.bot.api.sendDocument(
        numericId,
        new InputFile(fs.createReadStream(filePath)),
        options,
      );
      logger.info({ jid, filePath }, 'Telegram document sent');
    } catch (err) {
      logger.error({ jid, filePath, err }, 'Failed to send Telegram document');
    }
  }

  ownsJid(jid: string): boolean {
    return jid.startsWith('tg:');
  }

  async disconnect(): Promise<void> {
    if (this.bot) {
      this.bot.stop();
      this.bot = null;
      logger.info('Telegram bot stopped');
    }
  }

  async setTyping(jid: string, isTyping: boolean): Promise<void> {
    if (!this.bot || !isTyping) return;
    try {
      const numericId = jid.replace(/^tg:/, '');
      await this.bot.api.sendChatAction(numericId, 'typing');
    } catch (err) {
      logger.debug({ jid, err }, 'Failed to send Telegram typing indicator');
    }
  }
}

registerChannel('telegram', (opts: ChannelOpts) => {
  const envVars = readEnvFile(['TELEGRAM_BOT_TOKEN']);
  const token =
    process.env.TELEGRAM_BOT_TOKEN || envVars.TELEGRAM_BOT_TOKEN || '';
  if (!token) {
    logger.warn('Telegram: TELEGRAM_BOT_TOKEN not set');
    return null;
  }
  return new TelegramChannel(token, opts);
});
