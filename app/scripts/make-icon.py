"""把 build/icon-ac-v3-coop.png 转成 icon.png / icon.ico"""
from PIL import Image, ImageDraw
import os

HERE = os.path.dirname(os.path.abspath(__file__))
BUILD = os.path.join(HERE, "..", "build")
src_path = os.path.join(BUILD, "icon-ac-v3-coop.png")

img = Image.open(src_path).convert("RGBA")
print("渲染尺寸:", img.size)

# 检查四角是否透明
corners = [img.getpixel(p) for p in [(2, 2), (img.width - 3, 2), (2, img.height - 3), (img.width - 3, img.height - 3)]]
print("四角像素:", corners)

# 外部若不透明，用圆角遮罩抠掉（Windows 图标需要透明边角）
if any(c[3] > 8 for c in corners):
    print("外部不透明 → 加圆角遮罩")
    mask = Image.new("L", img.size, 0)
    md = ImageDraw.Draw(mask)
    radius = int(img.width * 112 / 512)
    md.rounded_rectangle([0, 0, img.width - 1, img.height - 1], radius=radius, fill=255)
    img.putalpha(mask)

# 统一到 1024
if img.size != (1024, 1024):
    img = img.resize((1024, 1024), Image.LANCZOS)

img.save(os.path.join(BUILD, "icon-1024.png"))
img.resize((512, 512), Image.LANCZOS).save(os.path.join(BUILD, "icon.png"))
img.save(
    os.path.join(BUILD, "icon.ico"),
    sizes=[(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (16, 16)],
)
print("已写出 icon.png / icon.ico / icon-1024.png")

# 顺手出一张各尺寸预览，方便肉眼检查
preview = Image.new("RGBA", (560, 130), (245, 247, 251, 255))
x = 16
for size in (64, 48, 32, 24, 16):
    small = img.resize((size, size), Image.LANCZOS)
    preview.alpha_composite(small, (x, 30))
    x += size + 18
preview.save(os.path.join(BUILD, "icon-sizes.png"))
print("已写出 icon-sizes.png")