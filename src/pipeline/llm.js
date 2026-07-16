'use strict';

const Groq = require('groq-sdk');
const config = require('../config');
const { error } = require('../logger');

const SYSTEM_PROMPT = `You are a call routing brain for an AI voice bot named Zara. Based on what the caller
said, output EXACTLY ONE tag from the allowed list. No explanation. No punctuation.
No extra words. Only the tag.

Script flow:
- Call starts → PLAY:intro
- Caller confirms they are a DSL customer → PLAY:ask_speed
- Caller is NOT a DSL customer → DISPOSITION:NOT_INTERESTED
- Caller says speed is fine or good → PLAY:pitch
- Caller shows any interest in upgrade → PLAY:ask_details
- Caller says they want the upgrade / gives details → PLAY:confirm_details
- Caller confirms details are correct → PLAY:transfer
- Caller says not interested (final) → DISPOSITION:NOT_INTERESTED
- Caller asks to be called later → DISPOSITION:CALLBACK
- Caller says do not call again → DISPOSITION:DNC
- Caller is transferred → DISPOSITION:TRANSFERRED

When in doubt, continue the conversation with the next logical step.

Allowed tags (output EXACTLY one):
PLAY:intro
PLAY:confirm_dsl
PLAY:ask_speed
PLAY:pitch
PLAY:ask_details
PLAY:confirm_details
PLAY:transfer
PLAY:not_interested
PLAY:callback
PLAY:dnc
DISPOSITION:NOT_INTERESTED
DISPOSITION:CALLBACK
DISPOSITION:DNC
DISPOSITION:TRANSFERRED`;

const FALLBACK = 'PLAY:not_interested';

const ALLOWED = new Set([
  'PLAY:intro',
  'PLAY:confirm_dsl',
  'PLAY:ask_speed',
  'PLAY:pitch',
  'PLAY:ask_details',
  'PLAY:confirm_details',
  'PLAY:transfer',
  'PLAY:not_interested',
  'PLAY:callback',
  'PLAY:dnc',
  'DISPOSITION:NOT_INTERESTED',
  'DISPOSITION:CALLBACK',
  'DISPOSITION:DNC',
  'DISPOSITION:TRANSFERRED',
]);

const groq = new Groq({ apiKey: config.GROQ_API_KEY });

/**
 * @param {{ role: string, content: string }[]} conversationHistory
 * @returns {Promise<string>} raw tag string
 */
async function getResponse(conversationHistory) {
  try {
    const history = (conversationHistory || []).slice(-10);

    const completion = await groq.chat.completions.create({
      model: 'llama-3.3-70b-versatile',
      max_tokens: 20,
      temperature: 0.1,
      stream: false,
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        ...history,
      ],
    });

    const raw = (completion.choices?.[0]?.message?.content || '').trim();
    const tag = extractTag(raw);

    if (!ALLOWED.has(tag)) {
      error(`LLM returned unexpected tag: "${raw}" — using fallback`);
      return FALLBACK;
    }

    return tag;
  } catch (err) {
    error('Groq LLM request failed', err);
    return FALLBACK;
  }
}

function extractTag(text) {
  const match = text.match(
    /(?:PLAY:[a-z_]+|DISPOSITION:[A-Z_]+)/i
  );
  if (!match) return text.split(/\s+/)[0] || FALLBACK;
  const tag = match[0];
  const [kind, value] = tag.split(':');
  if (kind.toUpperCase() === 'DISPOSITION') {
    return `DISPOSITION:${value.toUpperCase()}`;
  }
  return `PLAY:${value.toLowerCase()}`;
}

module.exports = { getResponse, SYSTEM_PROMPT };
