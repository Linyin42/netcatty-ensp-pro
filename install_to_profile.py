import argparse
import json
import os
import shutil
import sqlite3
import sys
import time
from pathlib import Path

PLUGIN_ID = "com.linyin.ensp-pro"
DEFAULT_VERSION = "0.1.2"


def backup(path: Path) -> Path:
    stamp = time.strftime("%Y%m%d-%H%M%S")
    target = path.with_name(f"{path.name}.bak-{stamp}")
    if path.is_dir():
        shutil.copytree(path, target)
    else:
        shutil.copy2(path, target)
    return target


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--source-profile", required=True, help="profile containing the installed plugin")
    parser.add_argument("--target-profile", required=True, help="Netcatty profile to install into")
    parser.add_argument("--version", default=DEFAULT_VERSION, help="plugin version to copy")
    args = parser.parse_args()
    VERSION = args.version

    source_plugins = Path(args.source_profile) / "plugins"
    target_plugins = Path(args.target_profile) / "plugins"
    source_version = source_plugins / "packages" / PLUGIN_ID / VERSION
    target_version = target_plugins / "packages" / PLUGIN_ID / VERSION
    source_db = source_plugins / "plugins.sqlite"
    target_db = target_plugins / "plugins.sqlite"

    if not source_version.is_dir():
        raise SystemExit(f"source plugin version not found: {source_version}")
    if not target_db.is_file():
        raise SystemExit(f"target Netcatty plugin database not found: {target_db} (run Netcatty once first)")

    print(f"backup database -> {backup(target_db)}")
    if target_version.exists():
        print(f"backup version dir -> {backup(target_version)}")
        shutil.rmtree(target_version)
    target_version.parent.mkdir(parents=True, exist_ok=True)
    shutil.copytree(source_version, target_version)
    print(f"copied package -> {target_version}")

    src = sqlite3.connect(source_db)
    src.row_factory = sqlite3.Row
    plugin = dict(src.execute("select * from plugins where id=?", (PLUGIN_ID,)).fetchone())
    version = dict(src.execute(
        "select * from plugin_versions where plugin_id=? and version=?", (PLUGIN_ID, VERSION)
    ).fetchone())
    binding = src.execute(
        "select source_json from plugin_source_bindings where plugin_id=?", (PLUGIN_ID,)
    ).fetchone()
    src.close()

    db = sqlite3.connect(target_db)
    try:
        db.execute("""
            insert into plugins (id, enabled, active_version, installed_at, updated_at)
            values (?, ?, ?, ?, ?)
            on conflict(id) do update set
              enabled=excluded.enabled,
              active_version=excluded.active_version,
              updated_at=excluded.updated_at
        """, (plugin["id"], plugin["enabled"], plugin["active_version"], plugin["installed_at"], plugin["updated_at"]))
        db.execute("""
            insert into plugin_versions
              (plugin_id, version, manifest_json, archive_sha256, package_relative_path, installed_at)
            values (?, ?, ?, ?, ?, ?)
            on conflict(plugin_id, version) do update set
              manifest_json=excluded.manifest_json,
              archive_sha256=excluded.archive_sha256,
              package_relative_path=excluded.package_relative_path,
              installed_at=excluded.installed_at
        """, (
            version["plugin_id"], version["version"], version["manifest_json"],
            version["archive_sha256"], version["package_relative_path"], version["installed_at"],
        ))
        db.execute("""
            insert into plugin_runtime_state
              (plugin_id, plugin_version, status, runtime_kind, last_error, quarantined_at, updated_at)
            values (?, ?, 'stopped', 'utility', null, null, ?)
            on conflict(plugin_id, plugin_version) do update set
              status='stopped', runtime_kind='utility', last_error=null, quarantined_at=null, updated_at=excluded.updated_at
        """, (PLUGIN_ID, VERSION, int(time.time() * 1000)))
        if binding is not None:
            db.execute("""
                insert into plugin_source_bindings (plugin_id, source_json) values (?, ?)
                on conflict(plugin_id) do update set source_json=excluded.source_json
            """, (PLUGIN_ID, binding["source_json"]))
        db.commit()
    finally:
        db.close()

    print(f"installed {PLUGIN_ID}@{VERSION} into {target_plugins}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
