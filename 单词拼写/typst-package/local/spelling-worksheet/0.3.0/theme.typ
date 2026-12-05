// spelling-worksheet — theme system.
//
// One base theme as the foundation; every named theme is just an override
// dictionary merged on top of it. Users may equally pass a dictionary with
// only one or two fields for a partial override (see resolve).

// Grayscale (default): all-neutral grays; ink-saving to print, robust
// when photocopied.
#let base-theme = (
  ink: rgb("#1a1a1a"),        // model word (near-black)
  trace: rgb("#9a9a9a"),      // tracing word (mid gray)
  grid: rgb("#bdbdbd"),       // guide lines (light gray, stays in the back)
  tag-bg: rgb("#eeeeee"),     // level tag background
  tag-fg: rgb("#333333"),     // level tag text
  cn: rgb("#777777"),         // Chinese translation
  rule: rgb("#888888"),       // rules (below header, tag outline)
  gray: rgb("#777777"),       // auxiliary text ("Date:", …)
  footer: rgb("#999999"),     // page number
  date-rule: rgb("#adadad"),  // date line
)

#let default = base-theme

// Rice paper · warm brown notebook style
#let sepia = base-theme + (
  ink: rgb("#2a2521"),
  trace: rgb("#c8927e"),
  grid: rgb("#c8beb0"),
  tag-bg: rgb("#f2ebe0"),
  tag-fg: rgb("#6b4e3d"),
  cn: rgb("#8a7e70"),
  rule: rgb("#b08968"),
  gray: rgb("#8a7e70"),
  footer: rgb("#a79a8c"),
  date-rule: rgb("#b8ac9e"),
)

// Clear sky · cool blue (tracing and grid share one hue family)
#let sky = base-theme + (
  ink: rgb("#1f2a33"),
  trace: rgb("#7fa8c9"),
  grid: rgb("#b8cbd8"),
  tag-bg: rgb("#e8f1f7"),
  tag-fg: rgb("#2e5d7a"),
  cn: rgb("#6e7b85"),
  rule: rgb("#3e7ca3"),
  gray: rgb("#6e7b85"),
  footer: rgb("#94a3ad"),
  date-rule: rgb("#bbc8d1"),
)

#let themes = (default: default, sepia: sepia, sky: sky)

// A string resolves to a built-in theme; a dictionary is merged over
// base-theme (partial override).
#let resolve(theme) = {
  if type(theme) == str { themes.at(theme, default: default) }
  else { base-theme + theme }
}
