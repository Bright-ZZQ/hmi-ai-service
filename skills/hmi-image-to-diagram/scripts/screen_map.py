"""Calibrate reference-image coordinates to screen pixels and plan GUI drawing.

Subcommands:
  calibrate  fit a linear map from two or more anchor pairs
  to-screen  convert reference-image points to screen points
  to-ref     convert screen points back to reference-image points
  plan       expand a scene file into an ordered drawing checklist
"""

import argparse
import json
import math
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_native_document import SceneError, compile_scene, read_json  # noqa: E402

MAX_RESIDUAL_PX = 2.0
MAX_SCALE_MISMATCH = 0.01
MAX_LISTED_VERTICES = 8
UI_NAMES = {
    "Rectangle": "矩形", "Ellipse": "椭圆", "Polygon": "多边形",
    "Pipeline": "管道", "Polyline": "折线", "Line": "直线",
    "Text": "文本", "Group": "组合", "Button": "按钮",
}


class CalibrationError(ValueError):
    """Anchors are unusable for a calibration."""


def parse_point(raw):
    try:
        x, y = (float(part) for part in raw.split(","))
    except ValueError:
        raise argparse.ArgumentTypeError(f"expected X,Y but got {raw!r}")
    if not (math.isfinite(x) and math.isfinite(y)):
        raise argparse.ArgumentTypeError(f"coordinates must be finite: {raw!r}")
    return [x, y]


def parse_anchor(raw):
    parts = raw.split(":")
    if len(parts) != 2:
        raise argparse.ArgumentTypeError(f"expected REF_X,REF_Y:SCREEN_X,SCREEN_Y but got {raw!r}")
    return [parse_point(parts[0]), parse_point(parts[1])]


def fit_axis(pairs):
    """Least-squares fit of screen = scale * ref + offset for one axis."""
    count = len(pairs)
    mean_ref = sum(ref for ref, _ in pairs) / count
    mean_screen = sum(screen for _, screen in pairs) / count
    spread = sum((ref - mean_ref) ** 2 for ref, _ in pairs)
    if spread == 0:
        raise CalibrationError("anchors must differ on both axes")
    scale = sum((ref - mean_ref) * (screen - mean_screen) for ref, screen in pairs) / spread
    return scale, mean_screen - scale * mean_ref


def calibrate(anchors, ref_size=None):
    if len(anchors) < 2:
        raise CalibrationError("at least two anchors are required")
    scale_x, offset_x = fit_axis([(a[0][0], a[1][0]) for a in anchors])
    scale_y, offset_y = fit_axis([(a[0][1], a[1][1]) for a in anchors])
    if scale_x <= 0 or scale_y <= 0:
        raise CalibrationError("screen axes must grow with reference axes")
    residuals = [
        math.hypot(scale_x * ref[0] + offset_x - screen[0],
                   scale_y * ref[1] + offset_y - screen[1])
        for ref, screen in anchors
    ]
    warnings = []
    mismatch = abs(scale_x - scale_y) / max(scale_x, scale_y)
    if mismatch > MAX_SCALE_MISMATCH:
        warnings.append(
            f"X/Y scale differs by {mismatch:.1%}: the canvas aspect ratio does not match the "
            "reference image, or an anchor is off. Re-check the canvas size and the anchors."
        )
    if max(residuals) > MAX_RESIDUAL_PX:
        warnings.append(
            f"max residual {max(residuals):.1f}px exceeds {MAX_RESIDUAL_PX}px: re-pick the anchors."
        )
    if len(anchors) == 2:
        warnings.append("only two anchors: add a third point inside the canvas to verify the fit.")
    result = {
        "scale_x": scale_x, "offset_x": offset_x,
        "scale_y": scale_y, "offset_y": offset_y,
        "max_residual_px": max(residuals),
        "anchor_count": len(anchors),
        "warnings": warnings,
    }
    if ref_size:
        result["ref_size"] = list(ref_size)
        result["screen_size"] = [scale_x * ref_size[0], scale_y * ref_size[1]]
    return result


def to_screen(calibration, point):
    return [calibration["scale_x"] * point[0] + calibration["offset_x"],
            calibration["scale_y"] * point[1] + calibration["offset_y"]]


def to_ref(calibration, point):
    return [(point[0] - calibration["offset_x"]) / calibration["scale_x"],
            (point[1] - calibration["offset_y"]) / calibration["scale_y"]]


def read_calibration(path):
    data = read_json(path)
    for key in ("scale_x", "offset_x", "scale_y", "offset_y"):
        if not isinstance(data.get(key), (int, float)):
            raise CalibrationError(f"calibration file lacks {key}")
    return data


def element_kind(element):
    if element["type"] == "NodeSymbol":
        return UI_NAMES.get(element.get("hmi.type"), "图符")
    return UI_NAMES.get(element["type"], element["type"])


def unrotated_bounds(element):
    """[x, y, width, height] before rotation, in reference-image pixels."""
    info = element["_originInfo"]
    if "roateAngle" in element:
        center = element["roatePos"]
        return [center["x"] - info["width"] / 2, center["y"] - info["height"] / 2,
                info["width"], info["height"]]
    xs = [p["x"] for p in element["localRect"]]
    ys = [p["y"] for p in element["localRect"]]
    return [min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys)]


def vertices_of(element):
    for field in ("polygon", "line"):
        if field in element:
            return [[p["x"], p["y"]] for p in element[field]]
    return None


def minimal_base(scene):
    layer = str(scene.get("layer", "1"))
    return {"document": {"name": "plan", "elements": [], "pageProperty": {},
                         "layers": [{"id": layer}]}}


def decode_text(element, profile):
    import base64
    value = element.get("text")
    if value is None:
        return None
    if profile.get("text", {}).get("encoding") == "base64-utf8":
        return base64.b64decode(value).decode("utf-8")
    return value


def build_plan(scene, calibration, base=None, profile=None, only_batch=None):
    base = base or minimal_base(scene)
    output, compiler = compile_scene(base, scene, profile)
    elements = output["document"]["elements"][len(base["document"].get("elements", [])):]
    profile = compiler.profile
    names = {element["id"]: element["name"] for element in elements}
    spans = {key: (start, end) for key, start, end in compiler.batch_spans}
    if only_batch is not None and only_batch not in spans:
        raise SceneError(f"Unknown batch: {only_batch}")
    rows = []
    for key, (start, end) in spans.items():
        if only_batch is not None and key != only_batch:
            continue
        for element in elements[start:end]:
            bounds = unrotated_bounds(element)
            top_left = to_screen(calibration, bounds[:2])
            bottom_right = to_screen(calibration, [bounds[0] + bounds[2], bounds[1] + bounds[3]])
            vertices = vertices_of(element)
            row = {
                "batch": key,
                "kind": element_kind(element),
                "name": element["name"],
                "parent": names.get(element["pId"]),
                "ref_bounds": bounds,
                "panel": {"x": bounds[0], "y": bounds[1], "width": bounds[2], "height": bounds[3]},
                "screen_box": [top_left, bottom_right],
                "screen_center": to_screen(
                    calibration, [bounds[0] + bounds[2] / 2, bounds[1] + bounds[3] / 2]),
            }
            if vertices:
                row["ref_vertices"] = vertices
                row["screen_vertices"] = [to_screen(calibration, v) for v in vertices]
            if element["type"] == "Text":
                row["text"] = decode_text(element, profile)
            if "roateAngle" in element:
                row["rotation_deg"] = element["roateAngle"]
            bindings = element.get("dataBind") or {}
            for field, label in ((profile.get("button", {}).get("text_field"), "text"),
                                 (profile.get("button", {}).get("pressed_text_field"), "pressed_text")):
                if field and field in bindings:
                    row[label] = bindings[field]
            rows.append(row)
    return rows


def fmt(point):
    return f"({point[0]:.0f},{point[1]:.0f})"


def render_markdown(rows):
    lines = ["| # | 批次 | 类型 | 名称 | 内容 | 属性栏 x,y,宽,高 | 屏幕点击 | 备注 |",
             "| --- | --- | --- | --- | --- | --- | --- | --- |"]
    for index, row in enumerate(rows, 1):
        panel = row["panel"]
        box = f"{panel['x']:.1f}, {panel['y']:.1f}, {panel['width']:.1f}, {panel['height']:.1f}"
        if "screen_vertices" in row and len(row["screen_vertices"]) <= MAX_LISTED_VERTICES:
            screen = " → ".join(fmt(p) for p in row["screen_vertices"])
        elif "screen_vertices" in row:
            screen = (f"{len(row['screen_vertices'])} 个顶点，外接框 {fmt(row['screen_box'][0])} 到 "
                      f"{fmt(row['screen_box'][1])}；完整坐标用 --format json")
        else:
            screen = f"{fmt(row['screen_box'][0])} 到 {fmt(row['screen_box'][1])}"
        content = row.get("text", "")
        if "pressed_text" in row and row["pressed_text"] != row.get("text"):
            content = f"{content} / 按下：{row['pressed_text']}"
        notes = []
        if row.get("parent"):
            notes.append(f"属于组合「{row['parent']}」")
        if row["kind"] == "组合":
            notes.append("子件画完后选中并组合")
        if "rotation_deg" in row:
            notes.append(f"旋转 {row['rotation_deg']:g}°")
        cells = [str(index), row["batch"], row["kind"], row["name"], content, box, screen, "；".join(notes)]
        lines.append("| " + " | ".join(cell.replace("|", "\\|") for cell in cells) + " |")
    return "\n".join(lines)


def points_argument(values):
    return [parse_point(value) for value in values]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    commands = parser.add_subparsers(dest="command", required=True)

    cal = commands.add_parser("calibrate", help="fit the reference-to-screen map")
    cal.add_argument("--anchor", action="append", type=parse_anchor, required=True,
                     metavar="REF_X,REF_Y:SCREEN_X,SCREEN_Y",
                     help="a reference point and where it appears on screen; repeat 2 or more times")
    cal.add_argument("--ref-size", nargs=2, type=float, metavar=("W", "H"),
                     help="reference image pixel size, reports the expected on-screen size")
    cal.add_argument("--output", type=Path, help="write the calibration JSON here")

    for name, help_text in (("to-screen", "reference points to screen points"),
                            ("to-ref", "screen points to reference points")):
        convert = commands.add_parser(name, help=help_text)
        convert.add_argument("--calibration", type=Path, required=True)
        convert.add_argument("points", nargs="+", metavar="X,Y")

    plan = commands.add_parser("plan", help="expand a scene into a drawing checklist")
    plan.add_argument("--scene", type=Path, required=True)
    plan.add_argument("--calibration", type=Path, required=True)
    plan.add_argument("--base", type=Path, help="target snapshot; defaults to an empty canvas")
    plan.add_argument("--profile", type=Path, help="native format profile")
    plan.add_argument("--batch", help="only list this batch")
    plan.add_argument("--format", choices=("markdown", "json"), default="markdown")

    args = parser.parse_args(argv)
    try:
        if args.command == "calibrate":
            result = calibrate(args.anchor, args.ref_size)
            text = json.dumps(result, ensure_ascii=False, indent=2)
            if args.output:
                args.output.write_text(text + "\n", encoding="utf-8")
            print(text)
        elif args.command in ("to-screen", "to-ref"):
            calibration = read_calibration(args.calibration)
            convert = to_screen if args.command == "to-screen" else to_ref
            print(json.dumps([[round(v, 2) for v in convert(calibration, p)]
                              for p in points_argument(args.points)]))
        else:
            calibration = read_calibration(args.calibration)
            base = read_json(args.base) if args.base else None
            profile = read_json(args.profile) if args.profile else None
            rows = build_plan(read_json(args.scene), calibration, base, profile, args.batch)
            if args.format == "json":
                print(json.dumps(rows, ensure_ascii=False, indent=2))
            else:
                print(render_markdown(rows))
    except (OSError, ValueError, KeyError, TypeError, argparse.ArgumentTypeError) as error:
        print(f"Error: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
