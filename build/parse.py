import json, re, zipfile
from xml.etree import ElementTree as ET

M='{http://schemas.openxmlformats.org/spreadsheetml/2006/main}'
z=zipfile.ZipFile('/mnt/c/Users/Think/Downloads/剑桥一级词汇表.xlsx')
ss=[]
for si in ET.fromstring(z.read('xl/sharedStrings.xml')).findall(M+'si'):
    runs=[]; full=''
    for r in si.findall(M+'r'):
        rPr=r.find(M+'rPr'); color=None
        if rPr is not None:
            c=rPr.find(M+'color')
            if c is not None: color=c.get('rgb')
        t=r.find(M+'t'); txt=(t.text or '') if t is not None else ''
        runs.append((txt,color)); full+=txt
    if not runs:
        t=si.find(M+'t'); txt=(t.text or '') if t is not None else ''
        runs=[(txt,None)]; full=txt
    ss.append((full,runs))

CJK=re.compile(r'[\u3400-\u9fff]')

def parse_cell(runs):
    chars=[]; cols=[]
    for txt,color in runs:
        c=color[-6:] if color else '000000'
        for ch in txt:
            chars.append(ch); cols.append(c)
    s=''.join(chars)
    spans=[]
    if not CJK.search(s):
        pos=0
        for w in [w for w in re.split(r'\s{2,}', s.strip()) if w]:
            idx=s.find(w,pos); spans.append((w,idx,idx+len(w))); pos=idx+len(w)
    else:
        i=0; n=len(s)
        while i<n:
            if s[i].isascii() and s[i].isalpha():
                j=i
                while j<n:
                    ch=s[j]
                    if ch.isascii() and (ch.isalpha() or ch in "'-"):
                        j+=1
                    elif ch==' ':
                        k=j
                        while k<n and s[k]==' ': k+=1
                        if k<n and s[k].isascii() and s[k].isalpha():
                            j=k
                        else: break
                    else: break
                w=s[i:j].strip()
                spans.append((w,i,i+len(w)))
                i=j
            else: i+=1
    out=[]
    for idx,(w,a,b) in enumerate(spans):
        nxt=spans[idx+1][1] if idx+1<len(spans) else len(s)
        m=s[b:nxt].strip()
        m=m.strip(' ，,、;；')
        m=re.sub(r'\s+',' ',m).strip()
        out.append((w,[cols[a+k] for k in range(len(w))],m))
    return out

ws=ET.fromstring(z.read('xl/worksheets/sheet1.xml')); sd=ws.find(M+'sheetData')
levels=[]
for row in sd.findall(M+'row'):
    rn=int(row.get('r'))
    if rn<2 or rn>72: continue
    idx=int(row.find(M+"c[@r='B%d']"%rn).find(M+'v').text)
    words=parse_cell(ss[idx][1])
    levels.append({'n':rn-1,'words':[{'w':w,'c':c,'m':m} for w,c,m in words]})
print('levels',len(levels),'words',sum(len(l['words']) for l in levels))
empty=[(l['n'],w['w']) for l in levels for w in l['words'] if not w['m']]
print('empty meanings',len(empty),empty[:12])
for l in levels[:3]:
    print(l['n'],[(w['w'],w['m']) for w in l['words']])
json.dump(levels,open('build/levels.json','w'),ensure_ascii=False,indent=1)
