/**
 * Strips a Korean particle (조사) or a 하다/되다/시키다 ending from a word, so "커밋해줘" and "커밋을" can meet
 * "커밋". A stem keeps at least two characters unless it has no Hangul ("pdf에서" → "pdf"), so two-syllable
 * words only ever match themselves.
 */

const PARTICLES =
	"은 는 이 가 을 를 의 에 와 과 도 만 랑 나 로 에서 에게 께서 한테 으로 이랑 하고 까지 부터 처럼 보다 마다 조차 마저 밖에 이나 이라 라도 이라도 이며 이고 든지 이든 로서 으로서 로써 으로써".split(
		" ",
	);
// Particles that stack, as in 에서는 or 으로만.
const STACKING = "에 에서 에게 한테 로 으로 와 과 까지 부터 보다 처럼".split(" ");
const STACKED = "는 도 만".split(" ");
const ENDINGS = [
	"하다 한다 합니다 해 해요 했다 했어 했어요 했습니다 했는데 해줘 해줘요 해주세요 해주라 해줄래 해줄게 해달라 해달라고",
	"해야 해야지 해야해 해야돼 해야함 해서 하여 해도 해라 해봐 해보자 해놔 해둬 해놓고 하는 하는데 하기 하려고 하려면",
	"하면 하며 하자 하게 하지 하세요 하십시오 한 할 할게 할래 함",
	"되다 된다 됩니다 됐어 됐다 됐는데 되는 되는데 된 될 됨 되기 되게 되면 되고 되어 돼 돼야 돼서",
	"시켜 시켜줘 시키고 시키는 시킨 시킬 입니다 이야 인데",
]
	.join(" ")
	.split(" ");

const SUFFIXES = new Set([
	...PARTICLES,
	...STACKING.flatMap((base) => STACKED.map((particle) => `${base}${particle}`)),
	"들",
	...PARTICLES.map((particle) => `들${particle}`),
	...ENDINGS,
]);
const MAX_SUFFIX_LENGTH = Math.max(...[...SUFFIXES].map((suffix) => suffix.length));
const HANGUL = /[\uac00-\ud7a3]/;

export function hasHangul(value: string): boolean {
	return HANGUL.test(value);
}

/** The word without its longest particle or ending, or `undefined` when there is none to remove. */
export function hangulStem(word: string): string | undefined {
	if (!HANGUL.test(word.slice(-1))) return undefined;
	for (let length = Math.min(MAX_SUFFIX_LENGTH, word.length - 1); length > 0; length--) {
		if (!SUFFIXES.has(word.slice(-length))) continue;
		const stem = word.slice(0, -length);
		return stem.length > 1 || !HANGUL.test(stem) ? stem : undefined;
	}
	return undefined;
}

/** The words followed by the stems of those that have one. */
export function withHangulStems(words: readonly string[]): string[] {
	return [...words, ...words.flatMap((word) => hangulStem(word) ?? [])];
}

/** Whether two words are one Korean word with different particles or endings. */
export function sharesHangulStem(left: string, right: string): boolean {
	return hasHangul(left) && hasHangul(right) && (hangulStem(left) ?? left) === (hangulStem(right) ?? right);
}
