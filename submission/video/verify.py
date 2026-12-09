import json, re, subprocess, unicodedata, os, sys
from difflib import SequenceMatcher
txt=open("align.py").read(); lit=txt[txt.index("LINES=["):txt.index("]\n\ndef norm")+1]
ns={}; exec(lit,ns); LINES=dict(ns["LINES"]); ORDER=[l for l,_ in ns["LINES"]]
KEEP=["a1","a2","a3","x1","u1","u2","u3","c3","d1","d2","n1","n3","e1","e3","z1"]
def norm(w): return re.sub(r"[^a-z0-9]","",unicodedata.normalize("NFKD",w).lower())
def sim(a,b): return 1.0 if a==b else SequenceMatcher(None,a,b).ratio()
DIR=sys.argv[1] if len(sys.argv)>1 else "audioA"

def cover(want,got):
    """fraction of `want` matched, tolerant of mishearing (Patron -> Pichon)"""
    n,m=len(want),len(got)
    dp=[[0.0]*(m+1) for _ in range(n+1)]
    for i in range(1,n+1):
        for j in range(1,m+1):
            s=sim(want[i-1],got[j-1])
            dp[i][j]=max(dp[i-1][j], dp[i][j-1], dp[i-1][j-1]+(s if s>=0.6 else 0))
    return dp[n][m]/n

heard={}
for i in KEEP:
    subprocess.run(["ffmpeg","-y","-loglevel","error","-i",f"{DIR}/{i}.wav","-ar","16000","-ac","1","_t.wav"],check=True)
    subprocess.run(["whisper-cli","-m",os.path.expanduser("~/.cache/whisper/ggml-small.en.bin"),
                    "-f","_t.wav","-oj","-of","_t","--no-prints"],capture_output=True)
    heard[i]=[norm(w) for w in " ".join(t["text"] for t in json.load(open("_t.json"))["transcription"]).split() if norm(w)]

print(f"{'id':4} {'opening':>8} {'middle':>8} {'closing':>8}   verdict")
bad=0
for i in KEEP:
    want=[norm(w) for w in LINES[i].split() if norm(w)]
    g=heard[i]; k=max(3,len(want)//3)
    # a head/tail is checked against the matching end of what was heard
    h=cover(want[:k], g[:k+4]); t=cover(want[-k:], g[-(k+4):]); mid=cover(want,g)
    ok = h>=0.55 and t>=0.55 and mid>=0.70
    bad+= not ok
    print(f"{i:4} {h*100:7.0f}% {mid*100:7.0f}% {t*100:7.0f}%   {'intact' if ok else 'TRUNCATED'}")
print(f"\n{len(KEEP)-bad}/{len(KEEP)} lines complete from first word to last")

print("\nwords heard in a segment that belong only to a deleted line:")
CUT=[l for l in ORDER if l not in KEEP]
keepvocab={norm(w) for i in KEEP for w in LINES[i].split() if norm(w)}
leak=0
for c in CUT:
    uniq=[norm(w) for w in LINES[c].split() if norm(w) and norm(w) not in keepvocab]
    for i in KEEP:
        hits=[u for u in uniq if any(sim(u,g)>=0.85 for g in heard[i])]
        if hits: leak+=1; print(f"   {c} -> {i}: {hits}")
print("   none" if not leak else "")
