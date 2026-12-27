/**
 * Refuses the plainest abuse in what members write for others to read: display
 * name, username, profile, the note on a copy, and messages in an order. The
 * App Store asks for such a filter. What it misses is for reports (safety.js).
 *
 * Titles of books are not checked, since real books have these words in them.
 * The list is short on purpose: a Chinese phrase is found anywhere in a text,
 * so one that also turns up in ordinary sentences stops people selling books.
 * (曹操你看過嗎 is why the list has 操你媽 and not its first two characters.)
 */

const HAN = [
  '屌你', '𨳒你', '仆街', '冚家鏟', '冚家剷', '冚家铲', '死全家', '臭閪', '臭屄',
  '操你媽', '操你妈', '操你娘', '肏你', '草泥馬', '草泥马', '幹你娘', '干你娘', '狗娘養', '狗娘养',
  '婊子', '死基佬', '黑鬼', '支那豬', '支那猪', '支那狗', '裸聊', '約炮', '约炮', '兒童色情', '儿童色情',
];

const LATIN = new RegExp('(?<![\\p{L}])(?:' + [
  '(?:mother)?fuck\\p{L}*', 'cunts?', 'nigg(?:er|a)s?', 'faggots?', 'kikes?', 'whores?', 'sluts?', 'bitch(?:es)?',
  'cocksuckers?', 'assholes?', 'retard(?:s|ed)?', 'child porn\\p{L}*', 'kill yourself',
].join('|') + ')(?![\\p{L}])', 'u');

/* A username has no spaces to tell where a word ends. */
const IN_USERNAME = /fuck|nigger|nigga|faggot|cocksuck/;

const SWAPPED = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', '@': 'a', $: 's', '!': 'i' };

function plain(text) {
  return String(text || '').normalize('NFKC').toLowerCase().replace(/\p{Cf}/gu, '');
}

/** Digits and signs standing in for letters, only between or after letters. */
function unswapped(text) {
  return text.replace(/(?<=\p{L})[01345@$!]+(?=\p{L})/gu, (s) => [...s].map((c) => SWAPPED[c]).join(''));
}

export function offensive(text) {
  const t = plain(text);
  const han = t.replace(/\s+/g, '');
  return HAN.some((w) => han.includes(w)) || LATIN.test(t) || LATIN.test(unswapped(t));
}

export function offensiveUsername(name) {
  const t = plain(name);
  return IN_USERNAME.test(unswapped(t).replace(/[^a-z]/g, '')) || offensive(t.replace(/[^\p{L}\p{N}]+/gu, ' '));
}
