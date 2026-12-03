// Open permission cards, at most one per window + origin + set of kinds. A page
// that asks twice while the user is still deciding joins the card that is
// already open instead of stacking another one, and settling is idempotent so a
// late click or a destroyed guest cannot answer twice. Each request can also
// drop out on its own (drop), which is not an answer.
class PromptBook {
  constructor() {
    this.pending = new Map();
    this.seq = 0;
  }

  find(host, origin, kinds) {
    for (const prompt of this.pending.values()) {
      if (prompt.host === host && prompt.origin === origin &&
          prompt.kinds.join(',') === kinds.join(',')) return prompt;
    }
    return null;
  }

  open(host, origin, kinds, callback) {
    const existing = this.find(host, origin, kinds);
    if (existing) {
      existing.callbacks.push(callback);
      return { prompt: existing, joined: true };
    }
    const prompt = { id: ++this.seq, host, origin, kinds: [...kinds], callbacks: [callback] };
    this.pending.set(prompt.id, prompt);
    return { prompt, joined: false };
  }

  get(id) {
    return this.pending.get(Number(id)) || null;
  }

  // One request gives up (its guest navigated away or closed). Only that
  // request's callback is removed, so the other requests that joined the card
  // keep it. Returns true when the request was still waiting.
  drop(prompt, callback) {
    if (!this.pending.has(prompt.id)) return false;
    const i = prompt.callbacks.indexOf(callback);
    if (i < 0) return false;
    prompt.callbacks.splice(i, 1);
    return true;
  }

  settle(id) {
    const prompt = this.get(id);
    if (prompt) this.pending.delete(prompt.id);
    return prompt;
  }

  get size() {
    return this.pending.size;
  }
}

module.exports = { PromptBook };
