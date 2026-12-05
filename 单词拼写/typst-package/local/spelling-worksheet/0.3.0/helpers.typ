// spelling-worksheet — parsing, dictionary, and text helpers.

#let _dict = toml("dict.toml")

// ─────────────────────────── Dictionary ───────────────────────────

// Look a word up in the dictionary. Returns (syl: syllables, zh: Chinese)
// on a hit, none otherwise.
//   1. try the whole word;
//   2. words containing the manual dot "·" are retried without the dots
//      ("·" overrides the syllables, but the translation still comes from
//      the dictionary);
//   3. phrases are looked up word by word; only if every part hits is a
//      combined entry returned.
#let lookup(word) = {
  let k = lower(word.trim())
  let hit = _dict.words.at(k, default: none)
  if hit != none { return hit }
  if k.contains("·") {
    let h = _dict.words.at(k.replace("·", ""), default: none)
    if h != none { return h }
  }
  let parts = k.split(regex("\s+"))
  if parts.len() > 1 {
    let syls = ()
    let zhs = ()
    let ok = true
    for p in parts {
      let h = _dict.words.at(p, default: none)
      if h == none { ok = false } else {
        syls.push(h.syl)
        zhs.push(h.zh)
      }
    }
    if ok { return (syl: syls.join(" "), zh: zhs.join("")) }
  }
  none
}

// Strip the syllable dots for the two tracing lines
// (dots only appear in the model line).
#let plain(word) = word.replace("·", "")

// ─────────────────────────── Chinese ───────────────────────────

// Split a Chinese translation that is too long for one vertical column
// into two columns. Each column holds at most max-per-col characters.
// Prefer breaking after / ， ； ） and before （ so that parenthesized
// groups stay intact; with no natural breakpoint, split in half.
#let split-cn(zh, max-per-col: 6) = {
  let cs = zh.clusters()
  let n = cs.len()
  if n <= max-per-col { return (zh, "") }
  let cands = ()
  for i in range(n) {
    let ch = cs.at(i)
    if ch == "/" or ch == "，" or ch == "；" or ch == "）" { cands.push(i + 1) }
    if ch == "（" and i > 0 { cands.push(i) }
  }
  for c in cands {
    if c < n and c <= max-per-col and n - c <= max-per-col {
      return (cs.slice(0, c).join(), cs.slice(c).join())
    }
  }
  let c = calc.div-euclid(n, 2)
  (cs.slice(0, c).join(), cs.slice(c).join())
}

// ─────────────────────────── Content → text ───────────────────────────

// Recursively extract the plain text of a content value.
#let text-of(c) = {
  if c == none { return "" }
  if type(c) == str { return c }
  if type(c) in (int, float) { return str(c) }
  if c.has("text") and type(c.text) == str { return c.text }
  if c.has("body") { return text-of(c.body) }
  if c.has("children") {
    let s = ""
    for x in c.children { s += text-of(x) }
    return s
  }
  ""
}

// Join the buffered fragments into one line of text.
// Not join(): joining a single-element array returns the element itself,
// which may not be a string.
#let line-of(buf) = {
  let s = ""
  for x in buf { s += text-of(x) }
  s.trim()
}

// ─────────────────────────── Body parsing ───────────────────────────
//
// The document structure written by the user:
//   = Document title      ← only shown on the left of the page header
//   == Level name         ← one level
//   happy                 ← one word per line; several words may also be
//                            written on one line, separated by |
//
// Parsed into (doc-title:, levels:); each level is
//   (title: heading content, text: heading plain text, words: (word, ...))
//
// Typst turns a newline in the source into a standalone space node (spaces
// inside a line stay within text nodes), so meeting a space / parbreak
// means "the line ends here". Functions capture copies of values and
// cannot mutate outer bindings, so the state is threaded through pure
// functions on a state dictionary.

// Split the line buffered in buf into words at | and add them to the
// current level's words.
#let _flush(state) = {
  let line = line-of(state.buf)
  let words = if line != "" and state.cur != none {
    state.words + line.split("|").map(w => w.trim()).filter(w => w != "")
  } else { state.words }
  state + (words: words, buf: ())
}

// Close the current level: store it with its words in levels and reset.
#let _close-level(state) = {
  if state.cur == none { return state }
  let levels = state.levels
  levels.push((title: state.cur.title, text: state.cur.text, words: state.words))
  state + (levels: levels, words: (), cur: none)
}

#let parse(body) = {
  let state = (levels: (), words: (), buf: (), cur: none, doc-title: "")
  for c in body.children {
    let f = c.func()
    if f == heading {
      state = _flush(state)
      if c.depth == 1 {
        state = _close-level(state)
        state += (doc-title: text-of(c.body).trim())
      } else if c.depth == 2 {
        state = _close-level(state)
        state += (cur: (title: c.body, text: text-of(c.body).trim()))
      }
    } else if f == text or f == smartquote {
      state.buf.push(c)
    } else if repr(f) == "space" or f == parbreak {
      // space has no global function name to compare against,
      // so it is matched via repr
      state = _flush(state)
    }
    // other elements (labels, metadata, …) are ignored
  }
  state = _flush(state)
  state = _close-level(state)
  (doc-title: state.doc-title, levels: state.levels)
}
