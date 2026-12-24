"""Derive the Mac icon set and multi-size ICO from the same square artwork."""
import struct,subprocess,sys
from pathlib import Path

def icons(work):
    source=Path(__file__).resolve().parents[1]/'Resources/Icon.png'
    folder=work/'Halo.iconset'
    folder.mkdir(parents=True,exist_ok=True)
    for n in (16,32,128,256,512):
        for scale in (1,2):
            side=str(n*scale)
            outfile=folder/f"icon_{n}x{n}{'@2x' if scale==2 else ''}.png"
            subprocess.run(['sips','-z',side,side,source,'--out',outfile],stdout=subprocess.DEVNULL,check=True)
    subprocess.run(['iconutil','-c','icns',folder],check=True)
    images=[(n,(folder/f'icon_{n}x{n}.png').read_bytes()) for n in (16,32,128,256)]
    offset=6+16*len(images)
    data=bytearray(struct.pack('<HHH',0,1,len(images)))
    for n,b in images:
        data.extend(struct.pack('<BBBBHHII',n%256,n%256,0,0,1,32,len(b),offset))
        offset+=len(b)
    (work/'Halo.ico').write_bytes(data+b''.join(b for n,b in images))
if __name__=='__main__':icons(Path(sys.argv[1]))
