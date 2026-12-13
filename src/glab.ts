import { spawn } from 'child_process';
import * as vscode from 'vscode';

const output = vscode.window.createOutputChannel('Glab Stack');

export function getOutputChannel(): vscode.OutputChannel {
  return output;
}

/**
 * Runs `glab <args>` in the given directory and resolves with stdout.
 * stdin is closed so that an unexpected interactive prompt fails instead of hanging.
 * The command and its output are written to the "Glab Stack" output channel.
 */
export function glab(cwd: string, args: string[]): Promise<string> {
  output.appendLine(`$ glab ${args.map(quote).join(' ')}`);
  return new Promise((resolve, reject) => {
    const child = spawn('glab', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      output.append(chunk.toString());
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
      output.append(chunk.toString());
    });
    child.on('error', (error) => {
      output.appendLine(`glab failed to start: ${error.message}`);
      reject(new Error(`Could not run glab: ${error.message}`));
    });
    child.on('close', (code) => {
      if (code === 0) {
        resolve(stdout);
      } else {
        reject(new Error(lastLine(stderr) || lastLine(stdout) || `glab exited with code ${code}`));
      }
    });
  });
}

function quote(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

function lastLine(text: string): string {
  const lines = text.trim().split('\n');
  return lines[lines.length - 1]?.trim() ?? '';
}
