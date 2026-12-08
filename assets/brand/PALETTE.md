# Bonnie Browser palette

The brand colours come from `icon.svg`. The banner adds three darker tones for its backdrop. Everything here is original work released with the project under Apache-2.0.

## Brand colours

| Name | Hex | Where it comes from | Use |
|---|---|---|---|
| Bonnie Blue | `#3b6cf6` | icon gradient, start | Primary brand colour. First stop of the brand gradient, links and highlights in brand material. |
| Violet | `#7a4ff0` | icon gradient, 55 % | Middle stop of the brand gradient. Do not use alone for body text. |
| Coral | `#ff7a59` | icon gradient, end | Last stop of the brand gradient. Warm accent, used sparingly. |
| White | `#ffffff` | icon mark | The mark itself, and text on dark or gradient backgrounds. |

## Backdrop colours (banner only)

| Name | Hex | Use |
|---|---|---|
| Ink Blue | `#16224f` | Backdrop gradient, start. |
| Ink Violet | `#2a1d63` | Backdrop gradient, 55 %. |
| Ink Plum | `#47204f` | Backdrop gradient, end. |

These are darkened versions of the three brand colours. They keep white text readable: white on Ink Blue is about 15.3:1, on Ink Violet about 14.4:1 and on Ink Plum about 13.2:1 (WCAG contrast ratio, computed from the hex values, without the glow overlays).

## Gradients

Brand gradient, as used on the icon tile:

```
linear, from (10 %, 0 %) to (90 %, 100 %)
#3b6cf6 at 0 %  ->  #7a4ff0 at 55 %  ->  #ff7a59 at 100 %
```

Sheen over the tile: white at 28 % opacity fading to 0 % at half height, top to bottom.

Banner backdrop:

```
linear, top left to bottom right
#16224f at 0 %  ->  #2a1d63 at 55 %  ->  #47204f at 100 %
plus two radial glows: #3b6cf6 at 55 % opacity from the top left, #ff7a59 at 50 % opacity from the bottom right
```

## Rules

- Keep the three gradient stops in this order and direction. Do not recolour the mark; it is always white on the gradient tile.
- White text on the full brand gradient fails contrast at the coral end (about 2.6:1 on `#ff7a59`). Put text on the ink backdrop instead, as the banner does.
- Leave clear space around the icon tile of at least a quarter of its width.
- Text in brand SVG files uses the system font stack (`'Segoe UI', system-ui, Roboto, 'Noto Sans', 'Liberation Sans', Arial, sans-serif`). No font files are bundled, so the banner renders with whatever the viewer has installed.

## Files

| File | Content |
|---|---|
| `icon.svg` | Source of the mark, 1024 x 1024. |
| `icon.ico`, `png/` | Rendered from `icon.svg` by `tools/brand/build-icons.cjs`. |
| `banner.svg` | Repository banner, 1280 x 640. Plain SVG source, edited directly; reuses the geometry of `icon.svg`. |

The application interface has its own colour tokens in `apps/desktop/src/renderer/src/theme.css`. They are not part of this palette.
