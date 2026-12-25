# Design

**Read:** a call app for a group of friends who play games, used beside a game. App screens, no marketing.
**Dials:** ENERGY 1 / RHYTHM 1 / MOTION 1. The people and their pictures bring the energy.

## Identity

- **Rooms first.** The lobby greets you, says who is in a call, and shows live rooms large with faces.
  Quiet rooms are one short list. There is no column of servers or friends on the left.
- **Shape from the logo.** Pictures and controls are rounded squares, never circles.
- **Status is a bar** under the picture. Length and colour differ, and the word is always written nearby.
- **Chat is a sheet beside the rooms**, with bubbles: yours right, others left.
- **Call buttons say what they do.** Every one has a visible word below it.

It should not look like Discord, Meet or Teams. The indigo and the blue-black are BVC's own colours from
the first version: keep them, also in the logo and icons.

## Tokens

All in `web/css/style.css`, in `:root`. No literal colours below that block.

| Token | Dark | Light |
|---|---|---|
| `--bg` | #0b0d12 | #f4f5f9 |
| `--surface` | #12151c | #fff |
| `--text` | #eef0f6 | #141a2c |
| `--tone` (accent, can be chosen) | #4f5ef0 | #4f5ef0 |
| `--ok` (here, talking) | #34d399 | #059669 |

A call is always dark, so the video stands out. Font: Inter, for clear small text beside a game.

## Rules

- Contrast at least 4.5:1 for text in every theme. Status never by colour alone.
- Only `transform` and `opacity` move, below 300 ms, with `cubic-bezier(.23, 1, .32, 1)`. Nothing loops.
  "Reduce motion" and the setting of the device turn it off.
- Targets on phones at least 40 px, normally 44 px. No sideways scrolling at 360 px.
- Every list has a loading, empty and error text that says what to do.
- Copy: short, plain English. No em dash, no exclamation marks, no invented numbers.
- Say what is only local ("Only changes what you hear").
- The left auth panel is the only gradient, from the first version.
