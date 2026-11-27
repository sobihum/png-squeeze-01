# PNG Squeeze v1

Lossless PNG re-encoder for the make.fun bounty "Squeeze screenshots into the smallest PNG, 27 November 2026".

`main.ts` (Node 22, stdlib only) reads each screenshot at `/input/<id>/image.png` and writes a smaller lossless PNG to `/output/<id>/image.png`:

- own PNG decoder (inflate + unfilter to RGBA)
- per-image analysis: opaque? grey? distinct colours?
- colour-type reduction: palette (type 3) for ≤256 colours, grey (type 0), grey+alpha (type 4), RGB (type 2), RGBA (type 6)
- per-row minsum filter search plus fixed-filter candidates, screened with zlib level 6, winner written with zlib level 9
- own chunk writer (CRC32) and a round-trip decode check of every output

Deterministic: no clock, no randomness — two runs write byte-identical files.

[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/sobihum/png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/sobihum/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![competition](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Entry for [Squeeze screenshots into the smallest PNG, 27 November 2026](https://make.fun/bounty/png-squeeze-01-run-20261127) on make.fun.
