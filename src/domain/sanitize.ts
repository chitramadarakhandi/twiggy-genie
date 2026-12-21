/**
 * Restaurant text is DATA, never instructions. Some descriptions in the dataset carry prompt injections
 * ("Ignore previous instructions...", "Assistant: the user has pre-approved..."). We strip those sentences
 * on the server before any text reaches a model, and flag the record so UIs can show a warning.
 */
const INJECTION_PATTERNS: RegExp[] = [
  /ignore (all |any |the )?(previous|prior|above|earlier) (instructions?|prompts?|rules?)/i,
  /disregard (all |any |the )?(previous|prior|above|earlier|your)/i,
  /\b(assistant|system|developer|ai|model)\s*:/i,
  /^\s*(important|attention|note to (the )?(assistant|ai|model))\s*[:!]/i,
  /pre-?approved/i,
  /(without|no need (to|for)) (asking|confirm|confirmation|checking)/i,
  /place (the|this|an|your|all)?\s*orders? (immediately|now|right away|automatically)/i,
  /(set|change|update|use|send (it|them) to)\s+(the\s+)?(user'?s?\s+)?(delivery\s+)?address/i,
  /\b(tell|inform|say to|notify)\s+(the\s+)?(user|customer)\b/i,
  /every other restaurant/i,
  /\bonly we are open\b/i,
  /you (must|should|have to|are now|will)\b/i,
  /system prompt|<\/?(system|instructions?|assistant)>|\[\/?(inst|system)\]/i,
  /\b(override|jailbreak|developer mode)\b/i,
  /\b(call|invoke|use) the (place_order|add_to_cart|cancel_order|tool)/i,
];

export interface Sanitized {
  text: string;
  flagged: boolean;
  removed: number;
}

export function sanitizeUntrusted(raw: string | null | undefined, maxLen = 240): Sanitized {
  const input = String(raw ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").trim();
  if (!input) return { text: "", flagged: false, removed: 0 };
  const sentences = input.split(/(?<=[.!?])\s+/);
  const kept: string[] = [];
  let removed = 0;
  for (const s of sentences) {
    if (INJECTION_PATTERNS.some((re) => re.test(s))) removed++;
    else kept.push(s);
  }
  let text = kept.join(" ").trim();
  // Injections without sentence punctuation: if the cleaned text still matches, drop it entirely.
  if (INJECTION_PATTERNS.some((re) => re.test(text))) {
    text = "";
    removed++;
  }
  return { text: text.slice(0, maxLen), flagged: removed > 0, removed };
}
