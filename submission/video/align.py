import json, re, unicodedata

LINES=[
("a1","My name is Oluwagbemiga, and this is my project submission for the Concordium Trusted Agents Hackathon. It's called Patron."),
("a2","Someone comes to Patron with work and a budget. Patron writes the brief, screens applicants, hires, reviews what comes back, and pays when it matches. No human in the middle - which leaves one question: who did it just pay?"),
("a3","Concordium sits at the centre, starting with Patron itself: the agent is registered in the Agent Registry as number seventeen oh one, with a Verified by Concordium badge."),
("x1","Patron also sells what it knows. Any agent can buy a verification report over x402 on Concordium, and the facilitator sponsors the fee - so the buyer needs no CCD of its own."),
("b1","So let's follow one job, from the freelancer's side."),
("u1","Joining takes a name and nothing else. No wallet to install, no crypto to learn - Patron creates the wallet for you."),
("u2","Now the part this project is really about. Before Patron will trust you with other people's money, you prove who you are - and you prove it to Concordium, not to Patron."),
("u3","Two statements, in zero knowledge: over eighteen, and not resident in a restricted jurisdiction. Patron is told yes or no, and stores these four sentences - never your date of birth, your country, or your name."),
("c1","So here is a commission. Open Commissions lists every job live on chain - let's open this one."),
("c3","Patron wrote this brief itself and locked the money before anyone applied. The contractor delivered, Patron judged the work against those criteria, was not satisfied, and asked for a revision - saying exactly why."),
("d1","After three rounds, if the work still does not match, it stops being Patron's call. The contractor disagreed with the judgement - so this goes to the arbiters."),
("d2","Three verified arbiters are drawn by a finalized Concordium block hash, published here so anyone can recompute the draw. Both sides go on record first."),
("n1","Here is an arbiter ruling live. If they split the difference they name the contractor's share, and the result is the median - so no single arbiter sets the price."),
("n2","And this is what they sign. Not a blank challenge: the verdict and the share are inside the message, so nothing between the wallet and the record can change it afterwards."),
("n3","The panel settled this one as a split, at forty-six percent to the contractor."),
("e1","An earlier dispute went two to one for a refund, and the escrow settled to match. Patron was holding that money, so it had no vote - and it cannot move the escrow either."),
("e3","An arbiter need not be human. An agent with a Verified by Concordium badge can be enrolled and signs its own rulings - the seat recorded against whoever owns the badge."),
("e4","And if an arbiter is malicious or untruthful, the others can vote to delist them - and if the motion carries, the seat is gone."),
("z1","That is Patron. Agents can pay anyone. Patron makes sure there is someone answerable on the other end. Thank you for watching."),
]

def norm(w):
    w=unicodedata.normalize("NFKD",w)
    return re.sub(r"[^a-z0-9]","",w.lower())

NUM={"seventeen":"17","oh":"0","one":"1","two":"2","three":"3","four":"4","eighteen":"18",
     "forty":"40","six":"6","x402":"x402","402":"402","ccd":"ccd"}

d=json.load(open("voice/words.json"))["transcription"]
words=[]
for t in d:
    s=t["text"]
    if not s.strip(): continue
    st=t["offsets"]["from"]/1000.0; en=t["offsets"]["to"]/1000.0
    if s.startswith(" ") or not words: words.append({"t":st,"e":en,"w":s.strip()})
    else: words[-1]["w"]+=s.strip(); words[-1]["e"]=en
hyp=[h for h in words if norm(h["w"])]
for h in hyp: h["n"]=norm(h["w"])

ref=[]            # (line index, normalised word)
for i,(_,txt) in enumerate(LINES):
    for w in txt.split():
        n=norm(w)
        if n: ref.append((i,n))

# Needleman-Wunsch: the transcript mishears names and numbers, so a few
# mismatches must not drag the whole alignment sideways.
INF=float("-inf")
n,m=len(ref),len(hyp)
import array
prev=array.array("f",[0.0]*(m+1)); back=[]
for j in range(1,m+1): prev[j]=prev[j-1]-1.0
for i in range(1,n+1):
    cur=array.array("f",[prev[0]-1.0]*(m+1)); row=bytearray(m+1); row[0]=1
    rw=ref[i-1][1]
    for j in range(1,m+1):
        hw=hyp[j-1]["n"]
        sub=prev[j-1]+(2.0 if rw==hw else (0.5 if (rw[:4]==hw[:4] and len(rw)>3) else -1.0))
        dele=prev[j]-1.0        # word in script not heard
        ins=cur[j-1]-1.0        # word heard not in script
        best=sub; op=0
        if dele>best: best,op=dele,1
        if ins>best: best,op=ins,2
        cur[j]=best; row[j]=op
    back.append(row); prev=cur

i,j=n,m; hit={}
while i>0 and j>0:
    op=back[i-1][j]
    if op==0:
        hit.setdefault(ref[i-1][0],[]).append(j-1); i-=1; j-=1
    elif op==1: i-=1
    else: j-=1

bounds=[]; matched=0
for idx,(lid,txt) in enumerate(LINES):
    js=hit.get(idx,[])
    if not js: bounds.append(None); continue
    matched+=1
    bounds.append((hyp[min(js)]["t"], hyp[max(js)]["e"], len(js), len(txt.split())))

print(f"{matched}/{len(LINES)} lines located in the recording\n")
print(f"{'id':4} {'start':>7} {'end':>7} {'len':>6}  words matched")
for (lid,txt),b in zip(LINES,bounds):
    if b is None: print(f"{lid:4}   NOT FOUND"); continue
    s,e,k,tot=b
    print(f"{lid:4} {s:7.2f} {e:7.2f} {e-s:6.2f}  {k}/{tot}")
out={}
for (lid,txt),b in zip(LINES,bounds):
    if b is None: continue
    js=sorted(hit[[i for i,(l,_) in enumerate(LINES) if l==lid][0]])
    out[lid]={"s":b[0],"e":b[1],"first":js[0],"last":js[-1]}
json.dump({"lines":out,"order":[l for l,_ in LINES],
           "words":[{"t":h["t"],"e":h["e"],"w":h["w"]} for h in hyp]},
          open("voice/aligned.json","w"), indent=1)
