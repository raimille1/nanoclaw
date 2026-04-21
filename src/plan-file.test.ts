import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  writeInitialPlan,
  appendCheckpoint,
  readPlanFile,
  planFilePathFromGroupDir,
} from './plan-file.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-'));
});
afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('plan file I/O', () => {
  it('writes initial plan with goal and first steps', () => {
    const p = planFilePathFromGroupDir(tmpDir, 'lt-1');
    writeInitialPlan(p, {
      goal: 'migrate repo',
      firstSteps: ['scaffold', 'move auth'],
      iteration: 0,
      maxIterations: 200,
    });
    const txt = fs.readFileSync(p, 'utf-8');
    expect(txt).toContain('# Goal');
    expect(txt).toContain('migrate repo');
    expect(txt).toContain('<NEXT> scaffold');
    expect(txt).not.toContain('move auth'); // secondary first_steps are not written up-front
    expect(txt).toContain('# Progress');
  });

  it('appendCheckpoint marks prior NEXT done and adds new NEXT', () => {
    const p = planFilePathFromGroupDir(tmpDir, 'lt-2');
    writeInitialPlan(p, {
      goal: 'g',
      firstSteps: ['step one'],
      iteration: 0,
      maxIterations: 200,
    });
    appendCheckpoint(p, {
      progressNote: 'did step one',
      nextAction: 'step two',
      at: '2026-04-21T12:01:00Z',
      iteration: 1,
      maxIterations: 200,
    });
    const txt = fs.readFileSync(p, 'utf-8');
    // The prior "step one" entry should now be checked.
    expect(txt).toMatch(/- \[x\].*did step one/);
    expect(txt).toMatch(/- \[ \].*<NEXT> step two/);
    expect(txt).toContain('Iteration 1 / 200');
  });

  it('readPlanFile returns null if missing', () => {
    expect(readPlanFile(path.join(tmpDir, 'missing.md'))).toBeNull();
  });

  it('planFilePathFromGroupDir returns the right path', () => {
    const p = planFilePathFromGroupDir('/group', 'abc');
    expect(p).toBe('/group/tasks/abc/plan.md');
  });

  it('handles $ characters in progress/next notes without regex interpretation', () => {
    const p = planFilePathFromGroupDir(tmpDir, 'lt-dollar');
    writeInitialPlan(p, {
      goal: 'g',
      firstSteps: ['start'],
      iteration: 0,
      maxIterations: 10,
    });
    appendCheckpoint(p, {
      progressNote: 'bumped to $1.0 and $&',
      nextAction: 'push tag $v2',
      at: '2026-04-21T12:01:00Z',
      iteration: 1,
      maxIterations: 10,
    });
    const txt = fs.readFileSync(p, 'utf-8');
    expect(txt).toContain('bumped to $1.0 and $&');
    expect(txt).toContain('push tag $v2');
  });

  it('fallback appends when <NEXT> marker is missing', () => {
    const p = planFilePathFromGroupDir(tmpDir, 'lt-fallback');
    // Write a plan.md manually without <NEXT> marker.
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(
      p,
      `# Goal\ng\n\n# Status\nIteration 0 / 10\n\n# Progress\n- [x] first done\n\n# Notes\n`,
    );
    appendCheckpoint(p, {
      progressNote: 'recovered',
      nextAction: 'continue',
      at: '2026-04-21T12:01:00Z',
      iteration: 1,
      maxIterations: 10,
    });
    const txt = fs.readFileSync(p, 'utf-8');
    expect(txt).toMatch(/- \[x\].*recovered/);
    expect(txt).toMatch(/- \[ \] <NEXT> continue/);
    // No double blank line between Progress and Notes section.
    expect(txt).not.toContain('\n\n\n');
  });
});
