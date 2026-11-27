# PNG Squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/ariffforai/png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/ariffforai/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Squeeze screenshots into the smallest lossless PNG — an entry for the [png-squeeze-01-run-20261127 bounty](https://make.fun/bounty/png-squeeze-01-run-20261127). One program, `main.ts` (Node 22, stdlib only), reads eight 1280×720 RGBA screenshots from `/input/<id>/image.png` and writes each one back as the smallest PNG it can, losslessly, in `/output/<id>/image.png`, inside a 60-second wall for the whole set.

## How it squeezes

- **Colour-type reduction.** Each image is analysed first: a palette (colour type 3, entries ordered by count or by luminance, transparent entries first so tRNS stays short) when it holds at most 256 colours; grey (type 0) or grey+alpha (type 4) when every pixel is grey; RGB (type 2) when every pixel is opaque; RGBA (type 6) otherwise. A single transparent value shared by every non-opaque pixel is keyed by tRNS instead of an alpha channel.
- **Per-row filter search.** Four filter strategies are tried per form — unfiltered, minimum-sum-of-absolute-values, fewest-distinct-byte-pairs, and brute force (each row's five filters weighed by a real zlib run against the previous 32 KiB) — and the strategy that really compresses smallest is kept, ranked by an actual zlib run, not by a heuristic alone.
- **Optimal-parsing DEFLATE, written from scratch.** The winner is encoded by our own deflate: LZ77 matches found through a hash chain (long chains, 32-bit word-at-a-time match extension, positions inside a very long match reuse its continuation), then a shortest-path (optimal) parse over the matches under a bit-cost model, iterated three times as the Huffman code lengths settle, with dynamic Huffman blocks of 512 KiB and a fixed-Huffman fallback whenever a code-length set would not form a complete code. Deterministic: two runs write byte-identical files.
- **Verification gate.** Every written PNG is decoded again and compared pixel for pixel with the input; on any mismatch the same filtered data is written with zlib level 9 instead, so a defect in the custom encoder can never cost an instance.

## Practice-set result

On the kit's practice set (8 screenshots, scored by the kit's own scorer):

| instance | theme | bytes | scale bytes | points |
|----------|-------|------:|------------:|-------:|
| i001 | flat | 12,069 | 13,547 | 739 |
| i002 | rich | 49,582 | 55,063 | 733 |
| i003 | alpha | 101,538 | 107,892 | 706 |
| i004 | grey | 101,111 | 110,521 | 723 |
| i005 | flat | 15,940 | 18,669 | 764 |
| i006 | rich | 172,598 | 185,295 | 712 |
| i007 | alpha | 60,861 | 64,285 | 702 |
| i008 | grey | 24,318 | 26,807 | 729 |

**Total score 726,118 / 1,000,000** (house baseline fixed-paeth 1.0.0: 420,399), all 8 instances answered exactly, two runs byte-identical, whole-set runtime ≈ 25 s of the 60 s wall.

## Run it

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

No dependencies, no network, no build step: `node main.ts` on Node 22.
