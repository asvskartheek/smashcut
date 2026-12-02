"""
Optional cloud export on Modal (https://modal.com): renders an export's frames on many containers at once.

Off by default and never used by the editor on its own. Each container runs the same headless editor (Node + Chrome
Headless Shell + ffmpeg) on a copy of the project and renders one shard of frames to a video-only file; the local
editor then joins the shards and mixes the audio exactly as a local export does (POST /api/export with videoParts).

Setup (once):
    pip install modal
    modal token new                        # credentials live in ~/.modal.toml, never in this repo

Run (the editor must be running locally with the project open, so it can do the final join + audio mix):
    modal run cloud/modal_export.py --project ~/Smashcut/my-film [--shard-seconds 60] [--quality standard]
                                     [--cpu 8] [--editor http://127.0.0.1:4317] [--from-s 0 --to-s 0]

What moves over the network:
  * media files, once: they are stored in the Volume under a fingerprint (name, size, mtime), so later exports of
    the same project upload nothing but the small project files (clips, project.json, design.json, music renders);
  * each shard's video (~CRF 19 H.264, typically 5–15 Mbit/s at 1080p30) comes back once.
For an hour of 1080p footage that is several GB up the first time and a few GB down — on a slow uplink that, not the
rendering, decides whether the cloud is faster than the laptop (see the PR / docs for numbers).
"""

from __future__ import annotations

import hashlib
import json
import os
import pathlib
import shutil
import subprocess
import time
import urllib.request

import modal

REPO = pathlib.Path(__file__).resolve().parents[1]
APP_NAME = "smashcut-export"
VOLUME = "smashcut-export"

app = modal.App(APP_NAME)
vol = modal.Volume.from_name(VOLUME, create_if_missing=True)

image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("ffmpeg", "curl", "ca-certificates", "git", "fonts-liberation", "fonts-noto-color-emoji", "fonts-noto-cjk")
    .run_commands(
        "curl -fsSL https://deb.nodesource.com/setup_22.x | bash -",
        "apt-get install -y nodejs",
    )
    .add_local_dir(
        str(REPO),
        "/app",
        copy=True,
        ignore=["node_modules", ".git", "web/dist", "**/.studio", "**/__pycache__", "cloud/*.pyc"],
    )
    .run_commands(
        "cd /app && npm ci --no-audit --no-fund && npm run build:web",
        # the exact Chrome Headless Shell revision this playwright-core expects, with its system libraries
        "cd /app && npx playwright-core install --with-deps chromium-headless-shell",
    )
)

# --------------------------------------------------------------------------------------------------------------------
# worker
# --------------------------------------------------------------------------------------------------------------------

EDITOR_PORT = 4400


def _wait_http(url: str, timeout: float = 120) -> None:
    t0 = time.time()
    while time.time() - t0 < timeout:
        try:
            with urllib.request.urlopen(url, timeout=5) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(0.5)
    raise RuntimeError(f"editor did not start: {url}")


def _api(method: str, path: str, body: dict | None = None) -> dict:
    req = urllib.request.Request(
        f"http://127.0.0.1:{EDITOR_PORT}{path}",
        method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers={"content-type": "application/json"} if body is not None else {},
    )
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read() or b"null")


@app.function(image=image, volumes={"/vol": vol}, cpu=8.0, memory=8192, timeout=3 * 3600, max_containers=64, retries=1)
def render_shard(key: str, shard: int, from_s: float, to_s: float, quality: str, workers: int) -> dict:
    """Render project time [from_s, to_s) of project `key` to /vol/out/<key>/<shard>.mkv (video only)."""
    vol.reload()
    src = pathlib.Path("/vol/projects") / key
    manifest = json.loads((src / "media.json").read_text())
    # a private, writable copy of the small project files; media are symlinks into the Volume (read-only, shared)
    proj = pathlib.Path("/tmp/projects") / "p"
    shutil.copytree(src / "files", proj, dirs_exist_ok=True)
    (proj / "media").mkdir(parents=True, exist_ok=True)
    for name, fp in manifest.items():
        dst = proj / "media" / name
        dst.parent.mkdir(parents=True, exist_ok=True)
        if not dst.exists():
            os.symlink(f"/vol/media/{fp}/{pathlib.Path(name).name}", dst)
    home = pathlib.Path("/tmp/studio-home")
    home.mkdir(exist_ok=True)
    (home / "settings.json").write_text(json.dumps({"renderWorkers": workers}))
    env = {**os.environ, "STUDIO_PORT": str(EDITOR_PORT), "STUDIO_HOME": str(home), "STUDIO_PROJECTS": str(proj.parent), "STUDIO_ENCODER": "x264"}
    server = subprocess.Popen(["node", "--import", "tsx", "/app/server/index.ts", str(proj)], cwd="/app", env=env)
    t0 = time.time()
    try:
        _wait_http(f"http://127.0.0.1:{EDITOR_PORT}/api/state")
        job = _api("POST", "/api/export", {"format": "mp4", "from": from_s, "to": to_s, "quality": quality, "name": f"shard{shard}", "videoOnly": True})
        while True:
            st = _api("GET", "/api/state")
            j = next((x for x in st.get("jobs", []) if x["id"] == job["id"]), job)
            if j["status"] != "running":
                break
            time.sleep(1)
        if j["status"] != "done":
            raise RuntimeError(f"shard {shard} failed: {j.get('error')}")
        out = pathlib.Path("/vol/out") / key
        out.mkdir(parents=True, exist_ok=True)
        dst = out / f"{shard:05d}.mkv"
        shutil.copyfile(proj / j["output"], dst)
        vol.commit()
        return {"shard": shard, "path": str(dst.relative_to("/vol")), "seconds": round(time.time() - t0, 1), "bytes": dst.stat().st_size}
    finally:
        server.kill()


# --------------------------------------------------------------------------------------------------------------------
# local side
# --------------------------------------------------------------------------------------------------------------------

SKIP_DIRS = {".studio", ".git", "node_modules", "media"}


def _fingerprint(p: pathlib.Path) -> str:
    st = p.stat()
    return hashlib.sha1(f"{p.name}|{st.st_size}|{st.st_mtime_ns}".encode()).hexdigest()[:20]


def _timeline_end(project: dict) -> float:
    return max([i["start"] + i["duration"] for i in project.get("items", [])] or [project.get("duration", 0)])


def upload(project_dir: pathlib.Path) -> str:
    """Upload the project; media by fingerprint (once ever), the rest under a per-version key. Returns the key."""
    files = [f for f in project_dir.rglob("*") if f.is_file() and not (set(f.relative_to(project_dir).parts[:1]) & SKIP_DIRS)]
    media = [f for f in (project_dir / "media").rglob("*") if f.is_file()] if (project_dir / "media").exists() else []
    manifest = {str(f.relative_to(project_dir / "media")): _fingerprint(f) for f in media}
    h = hashlib.sha1(json.dumps(manifest, sort_keys=True).encode())
    for f in sorted(files):
        h.update(str(f.relative_to(project_dir)).encode())
        h.update(f.read_bytes())
    key = h.hexdigest()[:16]
    have = {e.path.split("/")[-1] for e in vol.listdir("/media")} if _exists("/media") else set()
    todo = [(f, manifest[str(f.relative_to(project_dir / "media"))]) for f in media if manifest[str(f.relative_to(project_dir / "media"))] not in have]
    total = sum(f.stat().st_size for f, _ in todo)
    print(f"upload: {len(todo)} new media files ({total / 2**30:.2f} GB), {len(files)} project files → key {key}")
    t0 = time.time()
    with vol.batch_upload(force=True) as batch:
        for f, fp in todo:
            batch.put_file(str(f), f"/media/{fp}/{f.name}")
        for f in files:
            batch.put_file(str(f), f"/projects/{key}/files/{f.relative_to(project_dir)}")
        import io
        batch.put_file(io.BytesIO(json.dumps(manifest).encode()), f"/projects/{key}/media.json")
    print(f"upload: done in {time.time() - t0:.0f} s")
    return key


def _exists(path: str) -> bool:
    try:
        vol.listdir(path)
        return True
    except Exception:
        return False


@app.local_entrypoint()
def main(project: str, shard_seconds: float = 60.0, quality: str = "standard", cpu_workers: int = 3,
         editor: str = "http://127.0.0.1:4317", from_s: float = 0.0, to_s: float = 0.0):
    project_dir = pathlib.Path(project).expanduser().resolve()
    p = json.loads((project_dir / "project.json").read_text())
    fps = p.get("fps", 30)
    end = to_s or _timeline_end(p)
    # shards on whole frames, so every frame is rendered exactly once
    frames = round((end - from_s) * fps)
    per = max(1, round(shard_seconds * fps))
    shards = [(k, from_s + a / fps, from_s + min(frames, a + per) / fps) for k, a in enumerate(range(0, frames, per))]
    key = upload(project_dir)
    print(f"render: {len(shards)} shards of ≤{shard_seconds:.0f} s on up to {len(shards)} containers")
    t0 = time.time()
    results = list(render_shard.starmap([(key, k, a, b, quality, cpu_workers) for k, a, b in shards]))
    print(f"render: done in {time.time() - t0:.0f} s (slowest shard {max(r['seconds'] for r in results):.0f} s)")
    out = project_dir / ".studio" / "cloud" / key
    out.mkdir(parents=True, exist_ok=True)
    parts = []
    t1 = time.time()
    for r in sorted(results, key=lambda r: r["shard"]):
        dst = out / f"{r['shard']:05d}.mkv"
        with open(dst, "wb") as fh:
            for chunk in vol.read_file(r["path"]):
                fh.write(chunk)
        parts.append(str(dst))
    print(f"download: {sum(r['bytes'] for r in results) / 2**30:.2f} GB in {time.time() - t1:.0f} s")
    # the local editor joins the parts (stream copy) and mixes the audio — the same final step as a local export
    req = urllib.request.Request(f"{editor}/api/export", method="POST", headers={"content-type": "application/json"},
                                 data=json.dumps({"format": "mp4", "from": from_s, "to": end, "quality": quality, "videoParts": parts}).encode())
    with urllib.request.urlopen(req, timeout=60) as r:
        job = json.loads(r.read())
    print(f"join: export job {job['id']} started in the editor — the file appears in the project's exports")
