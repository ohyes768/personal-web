#!/usr/bin/env python3
"""本地 dev 用 fixture 生成器：造出能让前端渲染真实内容的音频目录 + status.json + 转写 JSON。

只用于本地验证（DOUYIN_AUDIO_DIR 指向 ./data/dev-audio）。生产数据走 collector 真实落盘，
不经过此脚本。生成的 wav 是 44 字节 RIFF 头占位（后端只按文件名扫，不解析音频内容）。

用法:
  cd backend/douyin-processor
  .venv/Scripts/python scripts/make_dev_fixture.py
"""
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
AUDIO_DIR = ROOT / "data" / "dev-audio"
OUTPUT_DIR = ROOT / "data" / "output"
STATUS_FILE = ROOT / "data" / "status.json"

# RIFF/WAVE 最小合法头（44 字节），够 LocalAudioStore.glob 当文件用即可
WAV_HEADER = (
    b"RIFF" + (36).to_bytes(4, "little") + b"WAVE"
    + b"fmt " + (16).to_bytes(4, "little") + (1).to_bytes(2, "little")
    + (1).to_bytes(2, "little") + (16000).to_bytes(4, "little")
    + (16000).to_bytes(4, "little") + (2).to_bytes(2, "little")
    + (1).to_bytes(2, "little") + b"data" + (0).to_bytes(4, "little")
)

# (aweme_id, status, title, author, description, publish, confidence, audio_dur, transcript_text, segments, error)
FIXTURES = [
    {
        "id": "7380000000000000001",
        "status": "unread",
        "title": "2026 下半年 A 股配置思路：高股息 + 宽基打底",
        "author": "老张说财经",
        "description": "本期聊聊年底前的仓位结构，为什么我把底仓换成了红利指数加沪深 300。",
        "publish": "2026-11-28T20:15:00+08:00",
        "pending_at": "2026-11-29T09:46:11+08:00",
        "processed_at": "2026-11-29T10:02:33+08:00",
        "confidence": 0.94,
        "dur": 412.6,
        "text": (
            "各位好，今天把最近调仓的逻辑完整讲一遍。"
            "我的底仓现在是两部分：一半是红利指数，一半是沪深 300。"
            "为什么这么做，核心就一句话——年底之前，现金流比收益弹性重要。"
            "红利指数这边我选的是中证红利，股息率今年维持在 4% 到 5% 之间，"
            "成分股里银行和煤炭占比高，波动小，分红稳定。"
            "沪深 300 那一半我留着，是为了万一市场起来的时候不踏空。"
            "操作节奏上，我把每月的工资性现金流分成三份：一份定投 300，一份补红利，一份留作机动。"
            "这样不管涨跌，账户的现金流结构都不被打乱。"
            "最后提醒一句，这是我个人笔记，不构成投资建议，仓位比例一定要按自己的风险承受能力来定。"
        ),
        "segments": [
            {"text": "各位好，今天把最近调仓的逻辑完整讲一遍。", "start_time": 0.2, "end_time": 4.1},
            {"text": "我的底仓现在是两部分：一半是红利指数，一半是沪深 300。", "start_time": 4.6, "end_time": 10.3},
            {"text": "为什么这么做，核心就一句话——年底之前，现金流比收益弹性重要。", "start_time": 10.8, "end_time": 17.5},
            {"text": "红利指数这边我选的是中证红利，股息率今年维持在 4% 到 5% 之间，", "start_time": 18.2, "end_time": 24.9},
            {"text": "成分股里银行和煤炭占比高，波动小，分红稳定。", "start_time": 25.3, "end_time": 31.0},
            {"text": "沪深 300 那一半我留着，是为了万一市场起来的时候不踏空。", "start_time": 32.1, "end_time": 38.8},
            {"text": "操作节奏上，我把每月的工资性现金流分成三份：一份定投 300，一份补红利，一份留作机动。", "start_time": 40.0, "end_time": 49.6},
            {"text": "这样不管涨跌，账户的现金流结构都不被打乱。", "start_time": 50.1, "end_time": 55.9},
            {"text": "最后提醒一句，这是我个人笔记，不构成投资建议，仓位比例一定要按自己的风险承受能力来定。", "start_time": 57.0, "end_time": 68.4},
        ],
        "error": None,
    },
    {
        "id": "7380000000000000002",
        "status": "read",
        "title": "债基筛选三看：久期、杠杆、信用",
        "author": "稳赚小记",
        "description": "纯债基怎么挑，三分钟讲完三个硬指标。",
        "publish": "2026-11-20T14:30:00+08:00",
        "pending_at": "2026-11-20T17:16:02+08:00",
        "processed_at": "2026-11-20T17:40:18+08:00",
        "confidence": 0.88,
        "dur": 188.2,
        "text": (
            "纯债基挑起来其实就看三个硬指标。"
            "第一个是久期，久期越久，净值波动越大，回撤越深，所以要看自己能不能扛。"
            "第二个是杠杆，很多债基会加杠杆放大收益，杠杆比例别超过 110%。"
            "第三个是信用，看持仓里是不是有低评级的信用债，那是尾部风险的来源。"
            "三个都过关，再叠加一下最大回撤和夏普，基本就够用了。"
        ),
        "segments": [
            {"text": "纯债基挑起来其实就看三个硬指标。", "start_time": 0.5, "end_time": 4.2},
            {"text": "第一个是久期，久期越久，净值波动越大，回撤越深，所以要看自己能不能扛。", "start_time": 4.8, "end_time": 12.6},
            {"text": "第二个是杠杆，很多债基会加杠杆放大收益，杠杆比例别超过 110%。", "start_time": 13.2, "end_time": 21.5},
            {"text": "第三个是信用，看持仓里是不是有低评级的信用债，那是尾部风险的来源。", "start_time": 22.1, "end_time": 31.4},
            {"text": "三个都过关，再叠加一下最大回撤和夏普，基本就够用了。", "start_time": 32.0, "end_time": 39.8},
        ],
        "error": None,
    },
    {
        "id": "7380000000000000003",
        "status": "failed",
        "title": "宽基估值水位观察（上）",
        "author": "指数观察员",
        "description": "讲沪深 300 和创业板指的估值分位，识别失败。",
        "publish": "2026-11-15T11:00:00+08:00",
        "pending_at": "2026-11-15T17:15:44+08:00",
        "processed_at": "2026-11-15T17:16:02+08:00",
        "confidence": 0.0,
        "dur": 0.0,
        "text": "",
        "segments": None,
        "error": "ASR 服务超时：FunASR 容器在 600s 内未返回结果",
    },
    {
        "id": "7380000000000000004",
        "status": "pending",
        "title": "红利再投资 vs 落袋为安",
        "author": "老张说财经",
        "description": "还没处理完，排队中。",
        "publish": "2026-12-06T19:00:00+08:00",
        "pending_at": "2026-12-06T17:15:31+08:00",
        "processed_at": None,
        "confidence": 0.0,
        "dur": 0.0,
        "text": "",
        "segments": None,
        "error": None,
    },
]


def main():
    AUDIO_DIR.mkdir(parents=True, exist_ok=True)
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)

    videos = {}
    now = "2026-12-07T16:50:00+08:00"
    for f in FIXTURES:
        aid = f["id"]
        # 占位 wav（文件名 = aweme_id）
        (AUDIO_DIR / f"{aid}.wav").write_bytes(WAV_HEADER)

        rec = {
            "created_at": f["pending_at"],
            "status": f["status"],
            "updated_at": f["processed_at"] or now,
            "title": f["title"],
            "author": f["author"],
            "description": f["description"],
            "video_publish_time": f["publish"],
            "pending_at": f["pending_at"],
        }
        if f["processed_at"]:
            rec["processed_at"] = f["processed_at"]
        if f["status"] in ("unread", "read"):
            rec["is_read"] = f["status"] == "read"
            rec["read_at"] = f["processed_at"] if f["status"] == "read" else None
        if f["status"] == "read":
            rec["read_at"] = "2026-11-21T09:12:00+08:00"
        if f["error"]:
            rec["error"] = f["error"]
        videos[aid] = rec

        # 转写 JSON（仅 unread/read 有内容）
        if f["status"] in ("unread", "read"):
            out = {
                "aweme_id": aid,
                "title": f["title"],
                "author": f["author"],
                "description": f["description"],
                "video_publish_time": f["publish"],
                "upload_time": f["publish"],
                "text": f["text"],
                "segments": f["segments"],
                "confidence": f["confidence"],
                "audio_duration": f["dur"],
            }
            with open(OUTPUT_DIR / f"{aid}.json", "w", encoding="utf-8") as fp:
                json.dump(out, fp, ensure_ascii=False, indent=2)

    STATUS_FILE.write_text(
        json.dumps({"last_updated": now, "videos": videos}, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    print(f"fixture written: {len(FIXTURES)} videos")
    print(f"  audio dir : {AUDIO_DIR}")
    print(f"  output    : {OUTPUT_DIR}")
    print(f"  status    : {STATUS_FILE}")


if __name__ == "__main__":
    main()
