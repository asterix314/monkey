import json

levels=json.load(open('build/levels.json'))
RED="C62828"

def runs_for(word):
    out=[]
    for ch,c in zip(word['w'],word['c']):
        if c!="000000": c=RED
        if out and out[-1][1]==c: out[-1][0]+=ch
        else: out.append([ch,c])
    return out

def letters(w): return sum(ch.isalpha() for ch in w)
def esc(s): return s.replace('\\','\\\\').replace('"','\\"')

def split_cn(m):
    if len(m)<=4: return m,""
    cands=[]
    for pat,off in [('/',1),('，',1),('）',1),('（',0)]:
        idx=m.find(pat)
        if idx!=-1: cands.append(idx+off)
    idx=m.find('...')
    if idx!=-1: cands.append(idx+3)
    for c in cands:
        if 1<=c<len(m) and c<=4 and len(m)-c<=4:
            return m[:c],m[c:]
    c=len(m)//2
    return m[:c],m[c:]

data=[]
for lv in levels:
    ws=[]
    for w in lv['words']:
        m=w['m'] or "人名"
        m1,m2=split_cn(m)
        ws.append({'w':w['w'],'m1':m1,'m2':m2,'runs':runs_for(w),'long':letters(w['w'])>=9})
    data.append({'n':lv['n'],'words':ws})
json.dump(data,open('build/words.json','w'),ensure_ascii=False)

# ---- layout (mm) ----
PAGE_H = 297-13-15      # 269
TITLE_H = 24
HDR_H = 14.5
ROW_H = 16.0
CN_W = 13.0
W = 178
GRID_W = W-CN_W

def blanks(lv): return sum(1 for w in lv['words'] if w['long'])
def level_h(lv): return HDR_H + (len(lv['words'])+blanks(lv))*ROW_H

pages=[]; cur=[]; y=TITLE_H
for lv in data:
    h=level_h(lv)
    if y+h > PAGE_H:
        pages.append(cur); cur=[]; y=0
    cur.append((lv,y)); y+=h
if cur: pages.append(cur)

def fmt(x): return f"{x:.3f}mm"

HEAD = r'''
#set document(title: "剑桥一级词汇拼写练习")
#set text(font: "LXGW WenKai", size: 10pt, fill: rgb("#2b2b2b"))
#set par(leading: 0pt, spacing: 0pt)

#let fs = 20pt
#let cap = 0.890 * fs
#let xh = 0.516 * fs
#let dsc = 0.375 * fs
#let row-h = 16mm
#let cn-w = 13mm
#let grid-x = 13mm
#let grid-w = 165mm
#let top = (row-h - cap - dsc) / 2
#let base = top + cap
#let grid-col = rgb("#A6BCCB")
#let trace-col = rgb("#F0A8A8")
#let cn-col = rgb("#7a7a7a")

#let pg = page.with(
  paper: "a4",
  margin: (x: 16mm, top: 13mm, bottom: 15mm),
  footer: context align(center)[#text(size: 8pt, fill: rgb("#9a9a9a"))[· #counter(page).display() ·]],
)

#let guides = [
  #place(dx: grid-x, dy: top)[#line(length: grid-w, stroke: 0.5pt + grid-col)]
  #place(dx: grid-x, dy: top + cap - xh)[#line(length: grid-w, stroke: 0.5pt + grid-col)]
  #place(dx: grid-x, dy: base)[#line(length: grid-w, stroke: 0.5pt + grid-col)]
  #place(dx: grid-x, dy: base + dsc)[#line(length: grid-w, stroke: 0.5pt + grid-col)]
]

#let cnlabel(m1, m2) = {
  let t = {
    set par(leading: 0.5em)
    if m2 == "" {
      text(font: "LXGW WenKai", size: 10pt, fill: cn-col)[#m1]
    } else {
      text(font: "LXGW WenKai", size: 10pt, fill: cn-col)[#m1#linebreak()#m2]
    }
  }
  rotate(-90deg, reflow: true, t)
}

#let blankrow() = block(width: 178mm, height: row-h, guides)

#let wordrow(word) = block(width: 178mm, height: row-h)[
  #guides
  #place(dx: 0mm, dy: 0mm, block(width: cn-w, height: row-h)[
    #align(center + horizon)[#cnlabel(word.m1, word.m2)]
  ])
  #context {
    let x = 0pt
    for r in word.runs {
      let c = rgb("#" + r.at(1))
      let t = text(font: "Playwrite NZ Basic", fill: c, stroke: 0.42pt + c, size: fs, top-edge: "baseline", bottom-edge: "baseline")[#r.at(0)]
      place(dx: grid-x + x, dy: base, t)
      x += measure(t).width
    }
    place(dx: grid-x + x + 8mm, dy: base, text(font: "Playwrite NZ Basic", fill: trace-col, weight: "light", size: fs, top-edge: "baseline", bottom-edge: "baseline")[#word.w])
  }
]

#let tag(n) = box(fill: rgb("#EDF4EE"), radius: 1.6mm, inset: (x: 3.2mm, y: 1.2mm))[
  #text(size: 11pt, weight: "medium", fill: rgb("#3F6B4F"))[闯关#n]
]

#let header(n) = block(width: 178mm)[
  #grid(columns: (1fr, auto, 1fr), align: (left + horizon, center + horizon, right + horizon),
    [],
    tag(n),
    [#text(size: 9pt, fill: rgb("#777777"))[日期：] #box(width: 25mm, height: 3.6mm, stroke: (bottom: 0.5pt + rgb("#8f8f8f")))]
  )
]

#let titleblock = block(width: 178mm)[
  #align(center)[#text(size: 25pt, weight: "bold")[剑桥一级词汇拼写练习]]
  #v(4mm)
  #align(center)[#line(length: 44mm, stroke: 0.9pt + rgb("#A8C3AE"))]
  #v(2.5mm)
  #align(center)[#text(size: 9pt, fill: rgb("#8a8a8a"))[先看示范 · 再描红 · 最后在四线格上自己写]]
]
'''

out=[HEAD]
for pi,page in enumerate(pages):
    out.append('#pg[')
    if pi==0:
        out.append('  #place(dx: 0mm, dy: 0mm)[#titleblock]')
    for lv,y in page:
        out.append(f'  #place(dx: 0mm, dy: {fmt(y+6)})[#header({lv["n"]})]')
        ri=0
        for w in lv['words']:
            yy = y+HDR_H+ri*ROW_H
            runs_typ = "(" + ", ".join(f'("{a}", "{b}")' for a,b in w["runs"]) + ("," if len(w["runs"])==1 else "") + ")"
            out.append(f'  #place(dx: 0mm, dy: {fmt(yy)})[#wordrow((w: "{w["w"]}", m1: "{esc(w["m1"])}", m2: "{esc(w["m2"])}", runs: {runs_typ}))]')
            ri+=1
            if w['long']:
                yy2 = y+HDR_H+ri*ROW_H
                out.append(f'  #place(dx: 0mm, dy: {fmt(yy2)})[#blankrow()]')
                ri+=1
    out.append(']')

open('build/worksheet.typ','w').write('\n'.join(out)+'\n')
print('pages',len(pages),'levels per page',[len(p) for p in pages])
print('long words',sum(1 for l in data for w in l['words'] if w['long']))
