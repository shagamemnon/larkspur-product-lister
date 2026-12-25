#!/usr/bin/env python3
"""
Turn ingest-results/results.json into migrations/0004_seed_anchor_corpus.sql.

The 48 filenames are hand-written ground truth; the 48 `description` values are
what qwen3.8-27b actually returned for the same image. That makes every row a
labelled (right answer, wrong answer) pair -- the positive goes in as an
approved exemplar, the model's answer goes in as the paired negative.

Filenames are parsed into the anchor-word columns:
  brands      every brand in the title (26 of 48 list more than one, because
              these parts are cross-compatible)
  appliance   refrigerator / freezer / dryer / washer / range / dishwasher
  qualifiers  position and variant words (upper, in-door, french door, ...)
  part_noun   the head noun, after brands/appliance/qualifiers are removed
"""
import json, re, os, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

BRANDS = ["Amana","Whirlpool","IKEA","Bosch","Crosley","Electrolux","Frigidaire",
          "GE Profile","GE","Hotpoint","Haier","Kenmore Elite","Kenmore","LG",
          "Maytag","KitchenAid","Inglis","Samsung","RCA"]

APPLIANCE = {
    "refrigerator": "refrigerator", "fridge": "refrigerator",
    "freezer": "freezer", "dryer": "dryer", "washer": "washer",
    "range": "range", "oven": "range", "dishwasher": "dishwasher",
    "laundry center": "dryer", "microwave": "microwave",
}

QUALIFIERS = ["side-by-side","french door","front load","in door","in-door",
              "upper","top","middle","center","lower","left","right","inner",
              "outer","large","compact","folding","adjustable","slide-out"]

MODEL_RE = re.compile(r"^[A-Z0-9][A-Z0-9/.-]{4,}$")

def parse(title):
    rest = title
    brands = []
    for b in BRANDS:  # longest-first: "GE Profile" must win over "GE"
        m = re.search(r"\b" + re.escape(b) + r"\b", rest, re.I)
        if m:
            brands.append((m.start(), b))
            rest = re.sub(r"\b" + re.escape(b) + r"\b", " ", rest, flags=re.I)
    # primary brand = the one written first in the title, not first in BRANDS
    brands = [b for _, b in sorted(brands)]

    models = [t for t in title.split() if MODEL_RE.match(t) and any(c.isdigit() for c in t)]
    for m in models:
        rest = rest.replace(m, " ")

    # Strip every appliance word, not just the first: "Fridge or Freezer" and
    # "Laundry Center Combo Dryer" otherwise leave debris in the part noun.
    appliances = []
    for word, canon in sorted(APPLIANCE.items(), key=lambda kv: -len(kv[0])):
        m = re.search(r"\b" + word + r"\b", rest, re.I)
        if m:
            appliances.append((m.start(), canon))
            rest = re.sub(r"\b" + word + r"\b", " ", rest, flags=re.I)
    appliances = list(dict.fromkeys(c for _, c in sorted(appliances)))
    appliance = appliances[0] if appliances else None

    quals = []
    for q in QUALIFIERS:
        if re.search(r"\b" + re.escape(q) + r"\b", rest, re.I):
            quals.append(q.replace("in door", "in-door"))
            rest = re.sub(r"\b" + re.escape(q) + r"\b", " ", rest, flags=re.I)

    part_noun = " ".join(rest.split()).lower()
    part_noun = re.sub(r"\b(or|and|the)\b", " ", part_noun)
    part_noun = " ".join(part_noun.split())
    return brands, appliance, appliances, sorted(set(quals)), part_noun, models

def q(v):
    if v is None:
        return "NULL"
    return "'" + str(v).replace("'", "''") + "'"

# Hand-written disambiguation cues for the part families that actually failed.
# Everything else gets its confusable_with list mined from the data and no cue.
VISUAL_CUES = {
    "glass shelf": "A refrigerator shelf: tempered glass bonded into a moulded plastic or extruded aluminium surround, with integral hooks, tabs or cantilever brackets on one long edge that hang on the liner rails. A picture frame, window sash or ceiling light panel has no mounting hooks and a mitred decorative moulding.",
    "crisper drawer glass cover": "The glass lid that sits over a crisper drawer: framed glass with a humidity slider or vent cut into the frame, and rails along the side edges. Not a display case, grow light or cabinet door.",
    "crisper drawer glass cover shelf": "The glass lid that sits over a crisper drawer: framed glass with a humidity slider or vent cut into the frame, and rails along the side edges.",
    "crisper drawer pan cover": "Framed glass or plastic cover for a produce drawer; look for the humidity control slider.",
    "door hinge": "A stamped or cast steel appliance door hinge, usually with a counterweight arm or spring; not a window lock or cabinet bracket.",
    "door handle": "A tubular or extruded appliance door handle with end-cap mounting posts; not a towel bar or aluminium extrusion stock.",
    "wire harness": "A loom of appliance wiring with moulded multi-pin connectors and a part-number tag.",
    "ice bin auger": "An in-door ice storage bucket with a spiral auger and drive coupling at the back.",
    "ice crusher container": "An in-door ice storage bucket with a crusher blade assembly and drive coupling.",
    "flipper mullion": "The hinged centre post on a french-door refrigerator: a narrow vertical bar with a gear at one end and a gasket face; not a car antenna base.",
    "seal gasket silver": "A flexible magnetic door gasket in a rectangular loop; not a framed mirror.",
    "air fan duct cover assembly": "The moulded plastic evaporator cover with fan grille and air damper.",
}

def q(v):
    if v is None:
        return "NULL"
    return "'" + str(v).replace("'", "''") + "'"


def main():
    data = json.load(open(os.path.join(ROOT, "ingest-results", "results.json")))
    rows = data["original_results"]

    out = [
        "-- GENERATED by scripts/build-corpus-seed.py from ingest-results/results.json.",
        "-- Do not hand-edit; re-run the script instead.",
        "--",
        "-- 48 approved exemplars (the hand-written filenames are the ground truth)",
        "-- each paired with the title qwen3.8-27b actually returned for the same",
        "-- image, stored as a negative. part_vocabulary.confusable_with is mined",
        "-- from those negatives, so the prompt rules out the model's real mistakes",
        "-- rather than guessed ones.",
        "",
    ]

    parsed = []
    for i, r in enumerate(rows, 1):
        gt = r["filename"].rsplit(".", 1)[0]
        parsed.append((i, r, gt, parse(gt)))

    # part_vocabulary, with the observed wrong answers grouped by head noun
    vocab = {}
    for i, r, gt, (brands, appliance, appliances, quals, part_noun, models) in parsed:
        v = vocab.setdefault(part_noun, {"appliance": appliance, "wrong": [], "canonical": None})
        v["wrong"].append(r["description"])
        if v["canonical"] is None:
            v["canonical"] = " ".join(w.capitalize() for w in part_noun.split())

    out.append("-- part_vocabulary -------------------------------------------------------")
    for part_noun, v in sorted(vocab.items()):
        wrong = sorted(set(v["wrong"]))
        out.append(
            "INSERT OR REPLACE INTO part_vocabulary "
            "(part_noun, appliance, canonical_phrase, synonyms, confusable_with, visual_cue, observed_misses) VALUES ("
            f"{q(part_noun)}, {q(v['appliance'])}, {q(v['canonical'])}, '[]', "
            f"{q(json.dumps(wrong))}, {q(VISUAL_CUES.get(part_noun))}, {len(wrong)});"
        )
    out.append("")

    out.append("-- exemplars + paired negatives ------------------------------------------")
    for i, r, gt, (brands, appliance, appliances, quals, part_noun, models) in parsed:
        ai = r["description"]
        pid, nid = f"gt-{i:03d}", f"neg-{i:03d}"
        out.append(
            "INSERT OR REPLACE INTO image_metadata "
            "(id, published_description, ai_generated_description, approved_by_human, is_exemplar, "
            "brand, brands, appliance, appliances, qualifiers, part_noun, product_type, model_number, "
            "fitment_models, category, ai_model, prompt_version, source_filename) VALUES ("
            f"{q(pid)}, {q(gt)}, {q(ai)}, 1, 1, "
            f"{q(brands[0] if brands else None)}, {q(json.dumps(brands))}, {q(appliance)}, "
            f"{q(json.dumps(appliances))}, {q(json.dumps(quals))}, {q(part_noun)}, {q(part_noun)}, "
            f"{q(models[0] if models else None)}, {q(json.dumps(models))}, 'appliance part', "
            f"{q(r.get('model'))}, 'v1-no-anchors', {q(r['filename'])});"
        )
        out.append(
            "INSERT OR REPLACE INTO image_metadata "
            "(id, published_description, approved_by_human, is_negative, corrected_by, "
            "brand, brands, appliance, part_noun, category, ai_model, prompt_version, source_filename, exemplar_note) VALUES ("
            f"{q(nid)}, {q(ai)}, 1, 1, {q(pid)}, "
            f"{q(brands[0] if brands else None)}, {q(json.dumps(brands))}, {q(appliance)}, "
            f"{q(part_noun)}, 'appliance part', {q(r.get('model'))}, 'v1-no-anchors', {q(r['filename'])}, "
            f"{q('model output before anchor words were supplied')});"
        )
        out.append("")

    dest = os.path.join(ROOT, "migrations", "0004_seed_anchor_corpus.sql")
    open(dest, "w").write("\n".join(out) + "\n")
    print(f"wrote {dest}: {len(rows)} exemplars + {len(rows)} negatives, {len(vocab)} part nouns")


if __name__ == "__main__":
    main()
