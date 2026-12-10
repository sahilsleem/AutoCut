"""
Unit tests for server/render_engine.py resolution generalization (16:9 and 9:16).
Mocks subprocess.run and get_media_dimensions so no FFmpeg process is executed.
"""

import os
import tempfile
import unittest
from unittest.mock import patch, MagicMock

try:
    from server import render_engine
except ImportError:
    import render_engine


class TestRenderEngineResolution(unittest.TestCase):
    def test_resolve_project_resolution_supported_and_legacy(self):
        # Explicit 16:9
        self.assertEqual(
            render_engine.resolve_project_resolution({"resolution": {"width": 1920, "height": 1080, "aspectRatio": "16:9"}}),
            (1920, 1080, "16:9"),
        )
        # Explicit 9:16
        self.assertEqual(
            render_engine.resolve_project_resolution({"resolution": {"width": 1080, "height": 1920, "aspectRatio": "9:16"}}),
            (1080, 1920, "9:16"),
        )
        # Legacy missing resolution -> defaults to 1920x1080 (16:9)
        self.assertEqual(render_engine.resolve_project_resolution({}), (1920, 1080, "16:9"))

    def test_resolve_project_resolution_rejects_invalid(self):
        for bad in [
            {"resolution": {"width": 1280, "height": 720, "aspectRatio": "16:9"}},
            {"resolution": {"width": 1080, "height": 1080, "aspectRatio": "1:1"}},
            {"resolution": {"width": 1920, "height": 1080, "aspectRatio": "9:16"}},
            {"resolution": {"width": 1080, "height": 1920, "aspectRatio": "16:9"}},
            {"resolution": "invalid"},
        ]:
            with self.assertRaises(ValueError):
                render_engine.resolve_project_resolution(bad)

    def test_vertical_geometry_portrait_landscape_square(self):
        # Portrait 1080x1920 -> 1080x1920
        p = render_engine.calculate_clip_crop_params(1080, 1920, scale=1.0, pan_x=0.0, pan_y=0.0, target_width=1080, target_height=1920)
        self.assertEqual((p["scaled_w"], p["scaled_h"], p["crop_x"], p["crop_y"]), (1080, 1920, 0, 0))

        # Landscape 1920x1080 -> 3414x1920, crop_x=1167, crop_y=0
        l = render_engine.calculate_clip_crop_params(1920, 1080, scale=1.0, pan_x=0.0, pan_y=0.0, target_width=1080, target_height=1920)
        self.assertEqual((l["scaled_w"], l["scaled_h"], l["crop_x"], l["crop_y"]), (3414, 1920, 1167, 0))

        # Square 1000x1000 -> 1920x1920, crop_x=420, crop_y=0
        s = render_engine.calculate_clip_crop_params(1000, 1000, scale=1.0, pan_x=0.0, pan_y=0.0, target_width=1080, target_height=1920)
        self.assertEqual((s["scaled_w"], s["scaled_h"], s["crop_x"], s["crop_y"]), (1920, 1920, 420, 0))

    def test_render_project_9_16_commands_without_ffmpeg_execution(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            dummy_clip = os.path.join(tmpdir, "clip.mp4")
            with open(dummy_clip, "wb") as f:
                f.write(b"dummy")
            out_mp4 = os.path.join(tmpdir, "out.mp4")

            project = {
                "version": "1.0",
                "id": "py_vert",
                "name": "Py Vertical",
                "resolution": {"width": 1080, "height": 1920, "aspectRatio": "9:16"},
                "fps": 30,
                "media": [{"id": "m1", "width": 1920, "height": 1080}],
                "timeline": [
                    {
                        "id": "c1",
                        "mediaId": "m1",
                        "startTime": 0.0,
                        "duration": 3.0,
                        "sourceStart": 0.0,
                        "transform": {"scale": 1.0, "x": 0.0, "y": 0.0, "fitMode": "cover"},
                    },
                    # Gap from 3.0 to 5.0 via voiceover duration 5.0
                ],
                "voiceover": {"duration": 5.0},
            }

            recorded_cmds = []

            def fake_run(cmd, *args, **kwargs):
                recorded_cmds.append(cmd)
                m = MagicMock()
                m.returncode = 0
                m.stdout = ""
                m.stderr = ""
                return m

            def fake_dims(path, fallback_w=None, fallback_h=None):
                if path == out_mp4:
                    return 1080, 1920, 5.0
                return 1920, 1080, 5.0

            with patch.object(render_engine.subprocess, "run", side_effect=fake_run), \
                 patch.object(render_engine, "get_media_dimensions", side_effect=fake_dims):
                res = render_engine.render_project(project, {"m1": dummy_clip}, None, out_mp4)

            self.assertTrue(res["success"])
            self.assertEqual((res["width"], res["height"], res["aspectRatio"]), (1080, 1920, "9:16"))
            # 1 segment + 1 trailing gap + 1 concat
            self.assertEqual(len(recorded_cmds), 3)

            seg_filter = recorded_cmds[0][recorded_cmds[0].index("-filter_complex") + 1]
            self.assertIn("scale=3414:1920", seg_filter)
            self.assertIn("crop=1080:1920:1167:0", seg_filter)

            gap_cmd_str = " ".join(recorded_cmds[1])
            self.assertIn("color=c=black:s=1080x1920", gap_cmd_str)

            # Frame overlay disabled by default on 9:16
            self.assertNotIn("-filter_complex", recorded_cmds[2])


if __name__ == "__main__":
    unittest.main(verbosity=2)
