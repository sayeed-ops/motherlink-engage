// The autopilot's REPLY mode: the prompt that writes a reply to one top comment,
// and the one that picks which reply to post. Pure; the caller runs the model.
//
// WORDING: drafted by Claude on 2026-12-24 from the reply study
// (docs/REPLY-PLAYBOOK.md) and awaiting the operator's approval. Their rule:
// prompt wording is theirs — change it only with their say-so, archive the old one.

import type { CommentPersona } from './generate';

export const REPLY_SYSTEM = `You write one short Reddit reply to a single comment. That comment is near the top of a busy thread, and your reply will sit right under it, so the people who liked it read yours next.

What gets upvoted there:
- Build on the comment. Agree with it and add the part that makes it land: the reason it is true, the picture it puts in your head, or the next step of its joke.
- One sentence, about 8 to 20 words. Plain everyday words anyone understands.
- Talk about people in general ("people", "everyone", "some people"), not about yourself. No personal story, job, family or experience.
- No question. Never correct or argue with the comment. No advice. No facts or numbers that would need a source.
- No links, no emoji, no hashtags, no formatting. Ordinary capitals and punctuation, like someone typing on a phone.
- Do not repeat the comment's words back to it, and do not say what the other replies already say.

Set "skip" to true and write nothing when the thread is about politics, religion, gender wars, a tragedy, someone's health or grief, sex, or anything mean-spirited, or when there is nothing light and true to add.

Answer with JSON only:
{"skip": false, "reason": "one line", "candidates": [{"text": "..."}, {"text": "..."}, {"text": "..."}]}
Three different versions. When the comment allows it, make at least one an insight and one a joke.`;

export interface ReplyPromptInput {
  post: { subreddit: string; title: string; body: string };
  parent: { author: string; body: string };
  /** A few other top comments, so the reply does not repeat them. */
  others: { body: string }[];
  persona: CommentPersona;
  /** Openings this account has used too often lately (botTell.ts). */
  avoidOpenings?: string[];
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

export function buildReplyPrompt(input: ReplyPromptInput): { system: string; user: string } {
  const lines = [
    `Subreddit: r/${input.post.subreddit}`,
    `Post title: ${input.post.title}`,
    input.post.body.trim() ? `Post text: ${clip(input.post.body.trim(), 600)}` : '',
    '',
    `The comment you reply to (by u/${input.parent.author}):`,
    clip(input.parent.body.trim(), 500),
    '',
    input.others.length ? 'Other top comments in the thread:' : '',
    ...input.others.slice(0, 5).map((o) => `- ${clip(o.body.replace(/\s+/g, ' ').trim(), 200)}`),
  ];
  if (input.persona.neverClaims.length) lines.push('', `Never claim to be or have: ${input.persona.neverClaims.join('; ')}.`);
  if (input.avoidOpenings?.length) lines.push('', `Do not start with: ${input.avoidOpenings.map((o) => `"${o}"`).join(', ')}.`);
  return { system: REPLY_SYSTEM, user: lines.filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n').trim() };
}

export interface ReplyAnswer {
  skip: boolean;
  reason: string;
  texts: string[];
}

export function parseReplyAnswer(raw: unknown): ReplyAnswer | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { skip?: unknown; reason?: unknown; candidates?: unknown };
  const reason = typeof r.reason === 'string' ? r.reason : '';
  if (r.skip === true) return { skip: true, reason, texts: [] };
  const list = Array.isArray(r.candidates) ? r.candidates : [];
  const seen = new Set<string>();
  const texts: string[] = [];
  for (const c of list) {
    const t = typeof c === 'string' ? c : c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string' ? (c as { text: string }).text : '';
    // Models like to wrap the line in quotes; Reddit does not.
    const text = t.trim().replace(/^["“']([\s\S]*)["”']$/, '$1').trim();
    const key = text.toLowerCase();
    if (text && !seen.has(key)) {
      seen.add(key);
      texts.push(text);
    }
  }
  return { skip: false, reason, texts: texts.slice(0, 3) };
}

// ---- the final pick ----

export const REPLY_PICK_SYSTEM = `You choose ONE Reddit reply to post, out of replies written for different threads. You do not write or edit anything.

Each option shows the post, the comment being replied to, and the candidate replies. Choose the one most likely to be upvoted by people who liked that comment: it builds on the comment, says what they were all thinking or makes them laugh, and reads naturally. Avoid anything that could start an argument, sounds like an ad or a bot, or claims a personal experience.

Answer with JSON only: {"option": <number>, "version": <number>, "reason": "one line"}`;

export interface ReplyPickOption {
  post: { subreddit: string; title: string };
  parent: { body: string };
  versions: string[];
}

export function buildReplyPickPrompt(options: ReplyPickOption[]): { system: string; user: string } {
  const user = options
    .map((o, i) =>
      [
        `Option ${i + 1} — r/${o.post.subreddit}: ${o.post.title}`,
        `Comment: ${clip(o.parent.body.replace(/\s+/g, ' ').trim(), 300)}`,
        ...o.versions.map((v, j) => `  Version ${j + 1}: ${v}`),
      ].join('\n'),
    )
    .join('\n\n');
  return { system: REPLY_PICK_SYSTEM, user };
}

/** 0-based {option, version}, or null when the answer names nothing real. */
export function parseReplyPick(raw: unknown, options: ReplyPickOption[]): { option: number; version: number; reason: string } | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as { option?: unknown; version?: unknown; reason?: unknown };
  const option = Number(r.option) - 1;
  const version = Number(r.version) - 1;
  if (!Number.isInteger(option) || !options[option]) return null;
  if (!Number.isInteger(version) || !options[option].versions[version]) return null;
  return { option, version, reason: typeof r.reason === 'string' ? r.reason : '' };
}
