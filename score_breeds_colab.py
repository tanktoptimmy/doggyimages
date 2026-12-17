# Run in Google Colab (GPU recommended, works on CPU too):
#   1. Upload `uk-dog-breeds-all.json` and zip/upload your `reference/` folder (e.g. `!unzip -q reference.zip`)
#   2. !pip install -q open-clip-torch pillow requests
#   3. !python score_breeds_colab.py
#   4. Download `scores.json` into your `doggyimages` repo folder.

import glob
import io
import json
import os
import requests
import torch
import open_clip
from PIL import Image

BREEDS_PATH = "uk-dog-breeds-all.json"
REF_DIR = "reference"
OUT_PATH = "scores.json"
BASE_URL = "https://spoggy.praxis-build.com/full"


def find_ref_image(slug: str) -> str | None:
    for ext in ("jpg", "jpeg", "png", "webp"):
        path = os.path.join(REF_DIR, f"{slug}.{ext}")
        if os.path.exists(path):
            return path
    matches = glob.glob(os.path.join(REF_DIR, f"{slug}.*"))
    return matches[0] if matches else None


def main() -> None:
    device = "cuda" if torch.cuda.is_available() else "cpu"
    model, _, preprocess = open_clip.create_model_and_transforms(
        "ViT-B-32", pretrained="laion2b_s34b_b79k", device=device
    )
    tokenizer = open_clip.get_tokenizer("ViT-B-32")
    model.eval()

    with open(BREEDS_PATH, "r", encoding="utf-8") as f:
        breeds = json.load(f)

    scores: dict[str, dict] = {}
    session = requests.Session()

    for idx, breed in enumerate(breeds, 1):
        slug = breed.get("slug") or breed["id"]
        name = breed["name"]
        url = f"{BASE_URL}/{slug}.jpg"

        try:
            resp = session.get(url, timeout=15)
            resp.raise_for_status()
            ai_img = Image.open(io.BytesIO(resp.content)).convert("RGB")
        except Exception as exc:
            print(f"[{idx}/{len(breeds)}] {slug}: failed to fetch AI image ({exc})")
            scores[slug] = {"score": 0.0, "simRef": None, "simText": 0.0, "error": str(exc)}
            continue

        ai_tensor = preprocess(ai_img).unsqueeze(0).to(device)
        text_tokens = tokenizer([f"a photo of a {name} dog"]).to(device)

        with torch.no_grad():
            ai_feat = model.encode_image(ai_tensor)
            ai_feat = ai_feat / ai_feat.norm(dim=-1, keepdim=True)

            text_feat = model.encode_text(text_tokens)
            text_feat = text_feat / text_feat.norm(dim=-1, keepdim=True)
            sim_text = float((ai_feat @ text_feat.T).item())

            sim_ref = None
            ref_path = find_ref_image(slug)
            if ref_path:
                ref_img = Image.open(ref_path).convert("RGB")
                ref_tensor = preprocess(ref_img).unsqueeze(0).to(device)
                ref_feat = model.encode_image(ref_tensor)
                ref_feat = ref_feat / ref_feat.norm(dim=-1, keepdim=True)
                sim_ref = float((ai_feat @ ref_feat.T).item())

        combined = (0.6 * sim_ref + 0.4 * sim_text) if sim_ref is not None else sim_text
        scores[slug] = {
            "score": round(combined * 100, 1),
            "simRef": round(sim_ref * 100, 1) if sim_ref is not None else None,
            "simText": round(sim_text * 100, 1),
        }
        if idx % 20 == 0 or idx == len(breeds):
            print(f"[{idx}/{len(breeds)}] scored {slug}: {scores[slug]['score']}")

    with open(OUT_PATH, "w", encoding="utf-8") as f:
        json.dump(scores, f, indent=2)
    print(f"Saved {len(scores)} scores to {OUT_PATH}")


if __name__ == "__main__":
    main()
