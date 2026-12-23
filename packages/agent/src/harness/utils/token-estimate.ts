// Every counted code unit is at or above the first Hangul block, so ASCII and Latin-1 text skips the scan.
const FIRST_CANDIDATE = /[\u1100-\uffff]/;

function isHangulKanaOrIdeograph(code: number): boolean {
	return (
		(code >= 0xac00 && code <= 0xd7af) || // Hangul syllables
		(code >= 0x4e00 && code <= 0x9fff) || // CJK unified ideographs
		(code >= 0x3040 && code <= 0x30ff) || // hiragana and katakana
		(code >= 0x1100 && code <= 0x11ff) || // Hangul jamo
		(code >= 0x3130 && code <= 0x318f) || // Hangul compatibility jamo
		(code >= 0x3400 && code <= 0x4dbf) || // CJK extension A
		(code >= 0xa960 && code <= 0xa97f) || // Hangul jamo extended-A
		(code >= 0xf900 && code <= 0xfaff) || // CJK compatibility ideographs
		(code >= 0xff65 && code <= 0xff9f) // halfwidth katakana
	);
}

/**
 * Text length for chars/4 token estimates, with each Hangul, kana or CJK ideograph counted as four characters
 * because each costs about one token. Other text, all ASCII included, counts as its length.
 */
export function tokenEstimateLength(text: string): number {
	const first = text.search(FIRST_CANDIDATE);
	if (first < 0) return text.length;
	let counted = 0;
	for (let index = first; index < text.length; index++) {
		if (isHangulKanaOrIdeograph(text.charCodeAt(index))) counted++;
	}
	return text.length + 3 * counted;
}
