from __future__ import annotations

import argparse
import asyncio
import json
import sys
from dataclasses import asdict
from pathlib import Path


def main() -> None:
    backend_root = Path(__file__).resolve().parents[1]
    if str(backend_root) not in sys.path:
        sys.path.insert(0, str(backend_root))

    from app.modules.members.merge import merge_databases

    parser = argparse.ArgumentParser(
        description="将单机 CWM 数据库按指定成员归属幂等合并到局域网共享数据库"
    )
    parser.add_argument("--source-dsn", required=True, help="源个人数据库 SQLAlchemy 异步 DSN")
    parser.add_argument("--target-dsn", required=True, help="目标共享数据库 SQLAlchemy 异步 DSN")
    parser.add_argument("--owner", required=True, help="归属成员标识（例如 jason）")
    parser.add_argument("--dry-run", action="store_true", help="仅预演统计，不写入目标库")
    args = parser.parse_args()
    report = asyncio.run(
        merge_databases(args.source_dsn, args.target_dsn, args.owner, dry_run=args.dry_run)
    )
    print(json.dumps(asdict(report), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
