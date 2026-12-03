"""图片存储：上传、读取、清理。

存储布局：
    data/images/{YYYYMM}/{image_id}.{ext}

image_id 格式与 post id 同款：{YYYYMMDDHHMMSS}-{6位hex随机}，
文件名即 id，天然带时间戳、按月分桶，无需索引文件。

读取策略与 post 详情页一致：id 即凭证，无独立鉴权。
"""

import re
import secrets
from datetime import datetime, timezone, timedelta
from pathlib import Path

from loguru import logger

EAST8 = timezone(timedelta(hours=8))

# 允许的图片类型：Content-Type → 扩展名
# image/jpg 是常见误写别名，与 image/jpeg 同义接收，回读统一规范化为 image/jpeg
IMAGE_TYPES: dict[str, str] = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/jpg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
}

# Content-Type → 扩展名 → 回读时用的 media type（jpg 规范化为 image/jpeg）
EXT_TO_MEDIA: dict[str, str] = {
    "png": "image/png",
    "jpg": "image/jpeg",
    "gif": "image/gif",
    "webp": "image/webp",
}

MAX_IMAGE_SIZE = 10 * 1024 * 1024  # 10MB，够文章配图用，防滥用

# id 与 post id 同构，防止路径穿越
_ID_PATTERN = re.compile(r"^\d{8}-\d{6}-[0-9a-f]{6}$")


def generate_image_id() -> str:
    """生成 image id：{YYYYMMDD}-{HHMMSS}-{6位hex随机}（含连字符，路径安全）"""
    now = datetime.now(EAST8)
    ts = now.strftime("%Y%m%d-%H%M%S")
    rand = secrets.token_hex(3)
    return f"{ts}-{rand}"


def valid_image_id(image_id: str) -> bool:
    """校验 image id 是否安全可读（防路径穿越）。

    服务端生成的 id 满足自家正则；客户端自定义 id（如确定性 feishu token）
    只要求安全字符集。两者都放行。
    """
    if not image_id or len(image_id) > 120:
        return False
    if "/" in image_id or "\\" in image_id or ".." in image_id:
        return False
    return all(c.isalnum() or c in "-_" for c in image_id) and image_id[0].isalnum()


def save_image(
    images_dir: Path,
    image_id: str,
    content_type: str,
    data: bytes,
) -> Path:
    """保存图片字节到按月分桶目录，返回文件路径。

    content_type 必须在 IMAGE_TYPES 白名单内（调用方已转 415）。
    分桶：服务端生成的 id 用自身前 6 位（年月）；客户端自定义 id
    长度不定、语义各异，统一落 `custom` 桶。
    """
    ext = IMAGE_TYPES[content_type]
    bucket = image_id[:6] if _ID_PATTERN.match(image_id) else "custom"
    month_dir = images_dir / bucket
    month_dir.mkdir(parents=True, exist_ok=True)
    file_path = month_dir / f"{image_id}.{ext}"
    file_path.write_bytes(data)
    return file_path


def find_image(images_dir: Path, image_id: str) -> tuple[Path, str] | None:
    """按 id 读取图片，返回 (路径, media_type)；不存在返回 None。

    文件不存在、id 非法均返回 None（调用方转 404）。
    扫描所有扩展名（jpg/jpeg 双后缀都试），与 save_image 同桶规则。
    """
    if not valid_image_id(image_id):
        return None
    bucket = image_id[:6] if _ID_PATTERN.match(image_id) else "custom"
    month_dir = images_dir / bucket
    if not month_dir.is_dir():
        return None
    for ext, media in EXT_TO_MEDIA.items():
        file_path = month_dir / f"{image_id}.{ext}"
        if file_path.is_file():
            return file_path, media
    return None


def cleanup_old_images(images_dir: Path, retention_days: int = 15) -> int:
    """删除 mtime 超过 retention_days 天的图片文件，返回删除数。

    与 post 清理同生命周期：文章过期，配图跟着失效。
    清空后的月份目录顺手删除，避免空目录堆积。
    """
    if not images_dir.exists():
        return 0

    cutoff = (datetime.now(EAST8) - timedelta(days=retention_days)).timestamp()
    deleted = 0
    for month_dir in images_dir.iterdir():
        if not month_dir.is_dir():
            continue
        for f in month_dir.iterdir():
            try:
                if f.is_file() and f.stat().st_mtime < cutoff:
                    f.unlink(missing_ok=True)
                    deleted += 1
            except Exception as e:
                logger.warning(f"图片清理失败 {f}: {e}")
        try:
            if not any(month_dir.iterdir()):
                month_dir.rmdir()
        except Exception:
            pass

    if deleted:
        logger.info(f"图片清理完成：删除 {deleted} 个过期文件（>{retention_days}d）")
    return deleted
