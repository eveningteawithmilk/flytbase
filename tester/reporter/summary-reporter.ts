import fs from 'node:fs';
import path from 'node:path';
import type { FullConfig, FullResult, Reporter, Suite, TestCase, TestResult } from '@playwright/test/reporter';

interface ScenarioReport {
  title: string;
  status: string;
  durationMs: number;
  error?: string;
  screenshot?: string;
  trace?: string;
  repro?: string;
}

class SummaryReporter implements Reporter {
  private results: ScenarioReport[] = [];
  private startedAt = 0;

  onBegin(_config: FullConfig, _suite: Suite): void {
    this.results = [];
    this.startedAt = Date.now();
  }

  onTestEnd(test: TestCase, result: TestResult): void {
    const screenshot = result.attachments.find((a) => a.name === 'screenshot' || a.contentType?.startsWith('image/'))?.path;
    const trace = result.attachments.find((a) => a.name === 'trace' || a.path?.endsWith('.zip'))?.path;
    const repro = result.attachments.find((a) => a.name === 'repro')?.path;

    const errorText = result.errors.length > 0
      ? result.errors.map((e) => (e.message ?? e.stack ?? String(e)).replace(/\u001b\[[0-9;]*m/g, '')).join('\n\n')
      : undefined;

    this.results.push({
      title: test.title,
      status: result.status,
      durationMs: result.duration,
      ...(errorText ? { error: errorText } : {}),
      ...(screenshot ? { screenshot } : {}),
      ...(trace ? { trace } : {}),
      ...(repro ? { repro } : {}),
    });
  }

  onEnd(result: FullResult): void {
    const passed = this.results.filter((r) => r.status === 'passed').length;
    const failed = this.results.filter((r) => r.status !== 'passed');
    const verdict = failed.length === 0 && result.status === 'passed' ? 'HEALTHY' : 'PROBLEMS FOUND';
    const totalMs = Date.now() - this.startedAt;
    const outDir = process.cwd();
    const timestamp = new Date().toISOString();

    const jsonReport = {
      verdict,
      timestamp,
      totalDurationMs: totalMs,
      passedCount: passed,
      failedCount: failed.length,
      scenarios: this.results,
    };

    const lines: string[] = [
      `# Test Report: ${verdict}`,
      '',
      `- **Run time:** ${timestamp}`,
      `- **Duration:** ${(totalMs / 1000).toFixed(1)}s`,
      `- **Passed:** ${passed} / ${this.results.length}`,
      `- **Failed:** ${failed.length}`,
      '',
      '## Scenarios',
      '',
      '| # | Scenario | Status | Time |',
      '|---|---|---|---|',
      ...this.results.map(
        (r, i) => `| ${i + 1} | ${r.title} | ${r.status === 'passed' ? 'PASS' : 'FAIL'} | ${(r.durationMs / 1000).toFixed(1)}s |`,
      ),
      '',
    ];

    if (failed.length > 0) {
      lines.push('## Problems', '');
      for (const f of failed) {
        lines.push(`### ${f.title}`, '');
        if (f.error) lines.push('```text', f.error.trim(), '```', '');
        if (f.screenshot) lines.push(`- **Screenshot:** \`${f.screenshot}\``);
        if (f.trace) lines.push(`- **Trace:** \`${f.trace}\``);
        if (f.repro) lines.push(`- **Steps to reproduce:** \`${f.repro}\``);
        lines.push('');
      }
    }

    fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(jsonReport, null, 2), 'utf8');
    fs.writeFileSync(path.join(outDir, 'report.md'), lines.join('\n'), 'utf8');
  }
}

export default SummaryReporter;
