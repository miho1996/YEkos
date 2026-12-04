# Builds web/emblem.png (relief layer for the coin) from docs/logo-source.webp. Run from the repo root.
import numpy as np
from PIL import Image, ImageFilter
from scipy import ndimage as nd
src = Image.open('docs/logo-source.webp').convert('L')
W = src.size[0]
a = np.array(src.resize((W*2, W*2), Image.LANCZOS)) > 128   # upscale for smoother edges
H = a.shape[0]
lab, n = nd.label(a)
sizes = nd.sum(a, lab, range(1, n+1))
cy, cx = H*0.55, H*0.5
def comp_at(y, x): return lab[int(y), int(x)]
helmet = lab == comp_at(H*0.58, H*0.5)          # helmet crown
plate  = lab == comp_at(H*0.40, H*0.20)          # upper "sky" plateau with circuit
print(n, sorted(sizes)[-5:], helmet.sum(), plate.sum())
# crop to the inner circle of the logo
ys, xs = np.nonzero(helmet | plate)
cxm = (xs.min()+xs.max())/2
R = 0.86*H/2   # inner black circle radius of the source logo (approx)
box = (int(cxm-R), int(H/2-R), int(cxm+R), int(H/2+R))
def crop(m): return Image.fromarray((m*255).astype(np.uint8)).crop(box).resize((1100,1100), Image.LANCZOS)
hel, pla = crop(helmet), crop(plate)
both = Image.fromarray(np.maximum(np.array(hel), np.array(pla)))
# groove around everything (carved outline)
dil = both.filter(ImageFilter.MaxFilter(15))
groove = np.clip(np.array(dil, float) - np.array(both, float), 0, 255)
groove = np.array(Image.fromarray(groove.astype(np.uint8)).filter(ImageFilter.GaussianBlur(3)), float)/255
# heights with bevel: blur the masks a bit, helmet higher than plateau
hb = np.array(hel.filter(ImageFilter.GaussianBlur(5)), float)/255
hb2 = np.array(hel.filter(ImageFilter.GaussianBlur(14)), float)/255     # soft dome inside helmet
pb = np.array(pla.filter(ImageFilter.GaussianBlur(4)), float)/255
val = np.zeros_like(hb); alpha = np.zeros_like(hb)
# plateau: medium relief
val = np.where(pb > 0, 212, val); alpha = np.maximum(alpha, pb*0.9)
# helmet: high relief, slightly domed
hv = 232 + 23*hb2
val = np.where(hb > pb, hv, val); alpha = np.maximum(alpha, hb*1.0)
# groove: dark
g = groove*(1-np.maximum(hb, pb))
val = np.where(g > alpha, 8, val); alpha = np.maximum(alpha, g*0.95)
out = np.dstack([val, val, val, alpha*255]).clip(0, 255).astype(np.uint8)
Image.fromarray(out, 'RGBA').save('web/emblem.png', optimize=True)

