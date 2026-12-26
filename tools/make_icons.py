"""生成 ForkSanctionGuard 图标（16/32/48/128 PNG）。
用法: python tools/make_icons.py
"""
from PIL import Image, ImageDraw
import os

SIZE = 512
BG = (36, 41, 47, 255)        # #24292f
GREEN = (45, 164, 78, 255)    # #2da44e
RED = (207, 34, 46, 255)      # #cf222e
WHITE = (255, 255, 255, 255)


def make_master() -> Image.Image:
    img = Image.new("RGBA", (SIZE, SIZE), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((16, 16, SIZE - 16, SIZE - 16), radius=96, fill=BG)

    # 盾牌外形
    shield = [(256, 76), (420, 132), (420, 300), (256, 436), (92, 300), (92, 132)]
    d.polygon(shield, fill=(255, 255, 255, 18))
    # 左绿右红（正常 / 制裁）
    d.pieslice((92, 132, 420, 560), 180, 360, fill=GREEN)  # 上半
    left = [(256, 76), (92, 132), (92, 300), (256, 436)]
    right = [(256, 76), (420, 132), (420, 300), (256, 436)]
    d.polygon(left, fill=GREEN)
    d.polygon(right, fill=RED)

    # fork 图形：三个节点 + 两条连线
    d.line((256, 250, 256, 330), fill=WHITE, width=26)
    d.line((256, 250, 172, 250), fill=WHITE, width=26)
    d.line((172, 250, 172, 172), fill=WHITE, width=26)
    d.ellipse((256 - 26, 330 - 26, 256 + 26, 330 + 26), fill=WHITE)
    d.ellipse((256 - 26, 250 - 26, 256 + 26, 250 + 26), fill=WHITE)
    d.ellipse((172 - 26, 172 - 26, 172 + 26, 172 + 26), fill=WHITE)
    d.ellipse((340 - 26, 250 - 26, 340 + 26, 250 + 26), fill=WHITE)
    d.line((256, 250, 340, 250), fill=WHITE, width=26)

    # 盾牌描边
    d.line(shield + [shield[0]], fill=(255, 255, 255, 200), width=14)
    return img


def main():
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    out_dir = os.path.join(root, "icons")
    os.makedirs(out_dir, exist_ok=True)
    master = make_master()
    for s in (16, 32, 48, 128):
        master.resize((s, s), Image.LANCZOS).save(os.path.join(out_dir, f"icon{s}.png"))
        print("wrote", os.path.join(out_dir, f"icon{s}.png"))


if __name__ == "__main__":
    main()
