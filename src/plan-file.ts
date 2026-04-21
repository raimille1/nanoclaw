import fs from 'fs';
import path from 'path';

export interface InitialPlanArgs {
  goal: string;
  firstSteps: string[];
  iteration: number;
  maxIterations: number;
}

export interface CheckpointArgs {
  progressNote: string;
  nextAction: string;
  at: string; // ISO timestamp
  iteration: number;
  maxIterations: number;
}

export function planFilePathFromGroupDir(
  groupDir: string,
  longTaskId: string,
): string {
  return path.join(groupDir, 'tasks', longTaskId, 'plan.md');
}

export function writeInitialPlan(
  filePath: string,
  args: InitialPlanArgs,
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const steps = args.firstSteps
    .map((s, i) => (i === 0 ? `- [ ] <NEXT> ${s}` : `- [ ] ${s}`))
    .join('\n');
  const body = `# Goal
${args.goal}

# Status
Iteration ${args.iteration} / ${args.maxIterations}

# Progress
${steps}

# Notes
`;
  fs.writeFileSync(filePath, body);
}

export function appendCheckpoint(
  filePath: string,
  args: CheckpointArgs,
): void {
  const prev = fs.readFileSync(filePath, 'utf-8');

  // Replace the previous NEXT line with a checked entry using progressNote,
  // then add a new unchecked NEXT line for nextAction.
  const nextLineRe = /- \[ \] <NEXT>.*$/m;
  const stamp = args.at;
  const doneLine = `- [x] ${stamp} — ${args.progressNote}`;
  const newNextLine = `- [ ] <NEXT> ${args.nextAction}`;

  let updated: string;
  if (nextLineRe.test(prev)) {
    updated = prev.replace(nextLineRe, `${doneLine}\n${newNextLine}`);
  } else {
    // No <NEXT> marker (corrupted or first run); append at end of Progress section.
    updated = prev.replace(
      /(# Progress\n[\s\S]*?)(\n#|$)/,
      (_match, progress, tail) =>
        `${progress}\n${doneLine}\n${newNextLine}\n${tail}`,
    );
  }

  // Replace iteration line.
  updated = updated.replace(
    /Iteration \d+ \/ \d+/,
    `Iteration ${args.iteration} / ${args.maxIterations}`,
  );

  fs.writeFileSync(filePath, updated);
}

export function readPlanFile(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
}
