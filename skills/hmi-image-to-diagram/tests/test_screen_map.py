"""Checks for coordinate calibration and the drawing checklist."""

import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest


SKILL_ROOT = Path(__file__).resolve().parent.parent
SCRIPT = SKILL_ROOT / "scripts" / "screen_map.py"
sys.path.insert(0, str(SKILL_ROOT / "scripts"))
from screen_map import CalibrationError, build_plan, calibrate, to_ref, to_screen  # noqa: E402
from build_native_document import SceneError, read_json  # noqa: E402


class CalibrationTests(unittest.TestCase):
    def test_two_anchors_recover_scale_and_offset(self):
        result = calibrate([[[0, 0], [100, 50]], [[1000, 500], [600, 300]]])
        self.assertAlmostEqual(result["scale_x"], 0.5)
        self.assertAlmostEqual(result["scale_y"], 0.5)
        self.assertAlmostEqual(result["offset_x"], 100)
        self.assertAlmostEqual(result["offset_y"], 50)
        self.assertEqual(to_screen(result, [200, 100]), [200, 100])
        self.assertEqual(to_ref(result, [600, 300]), [1000, 500])
        self.assertTrue(any("two anchors" in item for item in result["warnings"]))

    def test_residual_and_aspect_mismatch_are_reported(self):
        anchors = [[[0, 0], [0, 0]], [[100, 100], [100, 100]], [[50, 50], [60, 52]]]
        result = calibrate(anchors)
        self.assertGreater(result["max_residual_px"], 2)
        self.assertTrue(any("residual" in item for item in result["warnings"]))
        stretched = calibrate([[[0, 0], [0, 0]], [[100, 100], [100, 150]], [[50, 50], [50, 75]]])
        self.assertTrue(any("aspect ratio" in item for item in stretched["warnings"]))

    def test_unusable_anchors_are_rejected(self):
        with self.assertRaises(CalibrationError):
            calibrate([[[0, 0], [0, 0]]])
        with self.assertRaises(CalibrationError):
            calibrate([[[5, 0], [5, 0]], [[5, 9], [5, 9]]])
        with self.assertRaises(CalibrationError):
            calibrate([[[0, 0], [10, 10]], [[10, 10], [0, 0]]])

    def test_reports_expected_on_screen_size(self):
        result = calibrate([[[0, 0], [10, 20]], [[200, 100], [110, 70]]], ref_size=[200, 100])
        self.assertEqual(result["screen_size"], [100, 50])


class PlanTests(unittest.TestCase):
    scene = {
        "schema": "hmi-native-scene/v1", "namespace": "plan-test",
        "templates": {"readout": {"kind": "group", "name": "读数 · ${tag}", "children": [
            {"key": "value", "kind": "text", "bounds": [0, 0, 60, 18], "text": "${tag}"},
        ]}},
        "batches": [
            {"key": "pipes", "objects": [
                {"key": "supply", "kind": "polyline", "name": "供给",
                 "points": [[0, 0], [100, 0], [100, 40]]},
            ]},
            {"key": "labels", "objects": [
                {"key": "pit", "kind": "instance", "template": "readout",
                 "at": [20, 30], "params": {"tag": "PIT-101"}},
                {"key": "start", "kind": "button", "bounds": [0, 100, 60, 30],
                 "text": "开阀", "pressed_text": "关阀"},
                {"key": "vertical", "kind": "text", "bounds": [10, 10, 40, 12],
                 "text": "V1", "rotation_deg": 90},
            ]},
        ],
    }
    calibration = {"scale_x": 2, "offset_x": 10, "scale_y": 2, "offset_y": 5}

    def rows(self, **kwargs):
        return build_plan(self.scene, self.calibration, **kwargs)

    def test_rows_follow_scene_order_with_screen_coordinates(self):
        rows = self.rows()
        self.assertEqual([row["batch"] for row in rows],
                         ["pipes", "labels", "labels", "labels", "labels"])
        wire = rows[0]
        self.assertEqual(wire["kind"], "折线")
        self.assertEqual(wire["screen_vertices"], [[10, 5], [210, 5], [210, 85]])
        child, group = rows[1], rows[2]
        self.assertEqual((child["kind"], child["parent"], child["text"]), ("文本", "读数 · PIT-101", "PIT-101"))
        self.assertEqual(group["kind"], "组合")
        self.assertEqual(child["panel"], {"x": 20, "y": 30, "width": 60, "height": 18})
        self.assertEqual(child["screen_box"], [[50, 65], [170, 101]])

    def test_buttons_and_rotated_text_report_panel_values(self):
        by_name = {row["name"]: row for row in self.rows()}
        button = by_name["start"]
        self.assertEqual((button["kind"], button["text"], button["pressed_text"]), ("按钮", "开阀", "关阀"))
        rotated = by_name["vertical"]
        self.assertEqual(rotated["rotation_deg"], 90)
        self.assertEqual(rotated["panel"], {"x": 10, "y": 10, "width": 40, "height": 12})

    def test_batch_filter_and_unknown_batch(self):
        self.assertEqual({row["batch"] for row in self.rows(only_batch="pipes")}, {"pipes"})
        with self.assertRaises(SceneError):
            self.rows(only_batch="missing")

    def test_cli_markdown_and_json_outputs(self):
        with tempfile.TemporaryDirectory(prefix="hmi-plan-") as temporary:
            scene_path = Path(temporary) / "scene.json"
            calibration_path = Path(temporary) / "calibration.json"
            scene_path.write_text(json.dumps(self.scene), encoding="utf-8")
            calibration_path.write_text(json.dumps(self.calibration), encoding="utf-8")
            base = [sys.executable, "-X", "utf8", str(SCRIPT)]
            result = subprocess.run(
                base + ["plan", "--scene", str(scene_path), "--calibration", str(calibration_path)],
                capture_output=True, text=True, encoding="utf-8")
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("| 折线 | 供给 |", result.stdout)
            self.assertIn("子件画完后选中并组合", result.stdout)
            self.assertIn("按下：关阀", result.stdout)
            result = subprocess.run(
                base + ["plan", "--scene", str(scene_path), "--calibration", str(calibration_path),
                        "--format", "json", "--batch", "pipes"],
                capture_output=True, text=True, encoding="utf-8")
            self.assertEqual(len(json.loads(result.stdout)), 1)
            result = subprocess.run(
                base + ["to-screen", "--calibration", str(calibration_path), "5,5", "10,0"],
                capture_output=True, text=True, encoding="utf-8")
            self.assertEqual(json.loads(result.stdout), [[20, 15], [30, 5]])
            result = subprocess.run(
                base + ["calibrate", "--anchor", "0,0:10,5", "--anchor", "100,100:210,205"],
                capture_output=True, text=True, encoding="utf-8")
            self.assertEqual(json.loads(result.stdout)["scale_x"], 2)
            result = subprocess.run(base + ["to-ref", "--calibration", str(calibration_path), "bad"],
                                    capture_output=True, text=True, encoding="utf-8")
            self.assertNotEqual(result.returncode, 0)

    def test_example_scene_expands_with_the_regression_base(self):
        example = SKILL_ROOT / "examples" / "total-flow"
        rows = build_plan(read_json(example / "scene.json"),
                          {"scale_x": 1, "offset_x": 0, "scale_y": 1, "offset_y": 0},
                          base=read_json(example / "base.json"))
        self.assertEqual(len(rows), 1025 - 0)
        self.assertEqual({row["batch"] for row in rows},
                         {"pipes", "equipment", "instruments", "navigation"})


if __name__ == "__main__":
    unittest.main()
