/** The fixed demonstration account restored with the reconstructed CTSS disk. */
const LOGIN = [
  { prompt: /\bREADY\./i, line: 'LOGIN ELIZA' },
  { prompt: /\bPASSWORD\b/i, line: 'ELIZA' },
];

/** CTSS command level, reached only after the account has logged in. */
const COMMAND_PROMPT = /(?:^|\n)\s*R\s+\d+\.\d+\+\.\d+/i;

const matches = (pattern, text) => {
  pattern.lastIndex = 0;
  return pattern.test(text);
};

/**
 * A small rolling view of the terminal output, with waits that also work when
 * a prompt is divided between worker messages.
 */
export class CtssOutput {
  constructor(limit = 16384) {
    this.limit = limit;
    this.text = '';
    this.waiters = [];
    this.closed = false;
  }

  push(text) {
    this.text = (this.text + String(text)).slice(-this.limit);
    const ready = this.waiters.filter(({ pattern }) => matches(pattern, this.text));
    this.waiters = this.waiters.filter((waiter) => !ready.includes(waiter));
    for (const waiter of ready) {
      if (waiter.timer !== null) clearTimeout(waiter.timer);
      waiter.resolve(true);
    }
  }

  waitFor(pattern, { timeoutMs = 30000 } = {}) {
    if (this.closed) return Promise.resolve(false);
    if (matches(pattern, this.text)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const waiter = { pattern, resolve, timer: null };
      if (timeoutMs > 0) {
        waiter.timer = setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          resolve(false);
        }, timeoutMs);
      }
      this.waiters.push(waiter);
    });
  }

  close() {
    this.closed = true;
    for (const waiter of this.waiters) {
      if (waiter.timer !== null) clearTimeout(waiter.timer);
      waiter.resolve(false);
    }
    this.waiters.length = 0;
  }
}

/**
 * Type the reconstructed disk's public demonstration credentials, then stop
 * at command level so the visitor still chooses ELIZA and its script.
 */
export async function logInToCtss(output, typeLine, { timeoutMs = 30000 } = {}) {
  for (const step of LOGIN) {
    if (!(await output.waitFor(step.prompt, { timeoutMs }))) return false;
    if (!(await typeLine(step.line))) return false;
  }
  return output.waitFor(COMMAND_PROMPT, { timeoutMs });
}
