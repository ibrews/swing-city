"""Offline geometry, traffic and Blender command-line contract checks."""

import contextlib
import io
import math
from pathlib import Path
import random
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

import city_generator as city


class LayoutTests(unittest.TestCase):
    def test_grid_extents_and_curbs(self):
        self.assertAlmostEqual(city.ROADS[0], -city.EDGE)
        self.assertAlmostEqual(city.ROADS[-1], city.EDGE)
        for i in range(city.GRID_N):
            center = city.block_center(i)
            left, right = city.ROADS[i:i + 2]
            self.assertAlmostEqual(left + city.STREET_W / 2, center - city.BLOCK_SIZE / 2)
            self.assertAlmostEqual(right - city.STREET_W / 2, center + city.BLOCK_SIZE / 2)
            self.assertTrue(city.near_intersection(left))
            self.assertFalse(city.near_intersection(center))

    def test_buildings_fit_their_lots_and_repeat_for_seed(self):
        def generate(seed):
            boxes = []
            def box(name, center, size, material):
                boxes.append((name, center, size))
            with (patch.object(city, "bpy", Mock()), patch.object(city, "add_box", box),
                  patch.object(city, "mat_windows"), patch.object(city, "mat_emit")):
                city.build_all_blocks(random.Random(seed))
            return boxes

        boxes = generate(7)
        self.assertEqual(boxes, generate(7))
        self.assertNotEqual(boxes, generate(8))
        towers = [box for box in boxes if box[0].startswith("Bld_")]
        self.assertTrue(towers)
        lot = (city.BLOCK_SIZE - 2 * city.SIDEWALK_W) / city.LOTS_PER_SIDE
        for name, center, size in towers:
            _, i, j, li, lj, _ = name.split("_")
            for coord, width, block, index in zip(center, size, (i, j), (li, lj)):
                low = city.block_center(int(block)) - city.BLOCK_SIZE / 2 + city.SIDEWALK_W + int(index) * lot
                self.assertGreater(width, 0)
                self.assertGreaterEqual(coord - width / 2, low)
                self.assertLessEqual(coord + width / 2, low + lot)
            self.assertGreaterEqual(center[2] - size[2] / 2, -1e-10)

    def test_parked_cars_are_on_a_block_and_clear_of_crossings(self):
        parked = []
        def car(name, color):
            obj = Mock()
            parked.append(obj)
            return obj
        with patch.object(city, "make_car", car), contextlib.redirect_stdout(io.StringIO()):
            city.build_parked(random.Random(7))
        self.assertTrue(parked)
        for obj in parked:
            x, y, _ = obj.location
            for pos in (x, y):
                self.assertLess(abs(pos), city.EDGE)
                self.assertFalse(city.near_intersection(pos, clearance=0))
            along = x if obj.rotation_euler[2] in (0, math.pi) else y
            self.assertFalse(city.near_intersection(along, clearance=city.CAR_LEN / 2))

    def test_light_cycle_and_clearance(self):
        green, red = city.LIGHT_GREEN, city.LIGHT_ALLRED
        for at, expected in [(0, "NS"), (green, "X"), (green + red, "EW"),
                             (2 * green + red, "X"), (2 * (green + red), "NS")]:
            self.assertEqual(city.light_phase(at), expected)


class TrafficTests(unittest.TestCase):
    def make_cars(self, seed):
        with patch.object(city, "make_car", side_effect=lambda name, color: (name, color)):
            return city.build_traffic(random.Random(seed))

    def test_seeded_spawn_and_trajectory(self):
        original_rng = random.getstate()
        cars = self.make_cars(23)
        self.assertEqual(cars, self.make_cars(23))
        self.assertNotEqual(cars, self.make_cars(24))
        self.assertTrue(cars)
        groups = {}
        for c in cars:
            self.assertLessEqual(abs(c["s"]), city.EDGE)
            for q in city.ROADS:
                self.assertGreaterEqual(abs(c["s"] - q), city.STREET_W / 2 + 1.4)
            positions = groups.setdefault((c["axis"], c["lane"]), [])
            self.assertTrue(all(abs(c["s"] - p) >= city.CAR_LEN + city.MIN_GAP + 1.2 for p in positions))
            positions.append(c["s"])
        frames = city.simulate_traffic(cars, 150)
        self.assertEqual(frames, city.simulate_traffic(self.make_cars(23), 150))
        for frame in frames:
            self.assertEqual(len(frame), len(cars))
            for x, y, hd in frame:
                self.assertTrue(math.isfinite(hd))
                self.assertLessEqual(max(abs(x), abs(y)), city.EDGE + 5)
        self.assertEqual(random.getstate(), original_rng)

    def test_exhausted_spawn_retries_and_no_interior_crossing(self):
        with patch.object(city, "EDGE", 0):
            self.assertEqual(self.make_cars(7), [])
        with (patch.object(city, "GRID_N", 1), patch.object(city, "ROADS", [-city.EDGE, city.EDGE]),
              patch.object(city, "TURN_ODDS", 1)):
            cars = self.make_cars(8)
            self.assertTrue(cars)
            self.assertTrue(all(c["turn_q"] is None for c in cars))

    def test_all_four_right_turns_end_on_lane_without_extra_tick(self):
        ix, iy = city.ROADS[1], city.ROADS[4]
        for axis in ("NS", "EW"):
            for direction in (1, -1):
                with self.subTest(axis=axis, direction=direction):
                    ns = axis == "NS"
                    lane = ix + direction * city.LANE_HALF if ns else iy - direction * city.LANE_HALF
                    crossing = iy if ns else ix
                    c = dict(axis=axis, dirn=direction, lane=lane, turn_q=crossing)
                    city._begin_arc(c)
                    x, y, hd = city._arc_state(c["arc"])
                    entry = crossing - direction * city.STREET_W / 2
                    self.assertAlmostEqual(x, lane if ns else entry)
                    self.assertAlmostEqual(y, entry if ns else lane)
                    self.assertAlmostEqual(math.cos(hd), 0 if ns else direction)
                    self.assertAlmostEqual(math.sin(hd), direction if ns else 0)
                    c["arc"]["prog"] = c["arc"]["r"] * math.pi / 2 - 0.001
                    [(x, y, hd)] = city.simulate_traffic([c], 1)[0]
                    self.assertIsNone(c["arc"])
                    self.assertAlmostEqual(x, ix + direction * (city.STREET_W / 2 if ns else -city.LANE_HALF))
                    self.assertAlmostEqual(y, iy - direction * (city.LANE_HALF if ns else city.STREET_W / 2))
                    self.assertAlmostEqual(math.cos(hd), direction if ns else 0)
                    self.assertAlmostEqual(math.sin(hd), 0 if ns else -direction)

    def test_red_stop_line_and_off_city_wrap(self):
        stop = -(city.STREET_W / 2 + 0.8)
        car = dict(axis="EW", dirn=1, lane=-city.LANE_HALF, s=stop - 0.01,
                   v=city.CAR_SPEED, turn_q=None, arc=None)
        [(x, _, _)] = city.simulate_traffic([car], 1)[0]
        self.assertLessEqual(x, stop)
        car.update(s=city.EDGE + 5, v=city.CAR_SPEED)
        self.assertEqual(city.simulate_traffic([car], 1)[0][0][0], -(city.EDGE + 5))
        self.assertEqual(city.simulate_traffic([], 1), [[]])
        self.assertEqual(city.simulate_traffic([], 0), [])

    def test_invalid_counts_cannot_reach_scene_reset(self):
        for name, value in (("FRAMES", 1.5), ("LOTS_PER_SIDE", 2.5),
                            ("CARS_PER_LANE", 0.5), ("RAIN_COUNT", float("nan")),
                            ("PARKED_PER_ROAD", -1)):
            with (self.subTest(name=name), patch.object(city, name, value),
                  patch.object(city, "reset_scene", side_effect=AssertionError("reached scene reset"))):
                with self.assertRaises(ValueError):
                    city.build_city()

    def test_invalid_layout_fails_before_scene_reset(self):
        for key, value in (("GRID_N", 0), ("LOTS_PER_SIDE", 0), ("FRAMES", 0),
                           ("LANE_HALF", city.STREET_W / 2), ("DASH_STEP", 0), ("BLOCK_SIZE", math.inf)):
            with patch.object(city, key, value), patch.object(city, "reset_scene") as reset:
                with self.assertRaises(ValueError):
                    city.build_city()
                reset.assert_not_called()


class CLITests(unittest.TestCase):
    def setUp(self):
        bpy = Mock()
        bpy.context.scene.eevee.bl_rna.properties = {"taa_render_samples": SimpleNamespace(hard_max=4096)}
        blender = patch.object(city, "bpy", bpy)
        blender.start()
        self.addCleanup(blender.stop)

    def test_invalid_arguments_have_no_scene_or_file_side_effects(self):
        with tempfile.TemporaryDirectory() as root:
            out = str(Path(root) / "frames")
            for args in ([out, "wide"], [out, "0"], [out, "960", "-1"],
                         [out, "960", "540", "0"], ["gui", "32"], [""], [out, "960", "540", "4097"],
                         [out, "960", "540", "32", "extra"]):
                with self.subTest(args=args), patch.object(city, "build_city") as build:
                    with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as err:
                        city.main(args)
                    self.assertEqual(err.exception.code, 2)
                    build.assert_not_called()
            self.assertFalse(Path(out).exists())

    def test_gui_and_positional_render_contract(self):
        scene = (Mock(), Mock(), [], [], [])
        with (tempfile.TemporaryDirectory() as root,
              patch.object(city, "build_city", return_value=scene), patch.object(city, "setup_render") as setup,
              patch.object(city, "render_animation") as render, patch.object(city, "keyframe_animation") as keyframe):
            city.main(["gui"])
            setup.assert_called_with(scene[0], 960, 540, 32)
            keyframe.assert_called_once_with(*scene)
            out = Path(root) / "frames"
            with patch("sys.argv", ["blender", "--background", "--python", "city_generator.py", "--", str(out), "64", "32", "2"]):
                city.main()
            setup.assert_called_with(scene[0], 64, 32, 2)
            render.assert_called_once_with(*scene, str(out))
            self.assertEqual(list(out.iterdir()), [])

    def test_bad_output_path_fails_before_build(self):
        with tempfile.TemporaryDirectory() as root, patch.object(city, "build_city") as build:
            output = Path(root) / "occupied"
            output.write_text("existing content")
            stderr = io.StringIO()
            with contextlib.redirect_stderr(stderr), self.assertRaises(SystemExit) as err:
                city.main([str(output)])
            self.assertEqual(err.exception.code, 1)
            self.assertIn(str(output), stderr.getvalue())
            self.assertEqual(output.read_text(), "existing content")
            build.assert_not_called()

    def test_single_frame_camera(self):
        start, end = Mock(), Mock()
        with (patch.object(city, "FRAMES", 1), patch.object(city, "CAM_START", start, create=True),
              patch.object(city, "CAM_END", end, create=True), patch.object(city, "CAM_FWD_START", Mock(), create=True),
              patch.object(city, "CAM_FWD_END", Mock(), create=True), patch.object(city, "level_rot")):
            self.assertIs(city.camera_at(Mock(), 0), start.lerp.return_value)
            start.lerp.assert_called_once_with(end, 0)

    def test_render_failure_reports_frame_and_stops(self):
        with (tempfile.TemporaryDirectory() as root, patch.object(city, "bpy", Mock()) as bpy,
              patch.object(city, "camera_at"), patch.object(city, "set_light_colors")):
            previous = Path(root) / "f0000.png"
            previous.write_text("previous frame fixture")
            for failure in ({"CANCELLED"}, RuntimeError("write failed"), {"FINISHED"}):
                bpy.ops.render.render.reset_mock()
                bpy.ops.render.render.side_effect = [failure]
                with self.assertRaisesRegex(OSError, "f0000.png"):
                    city.render_animation(Mock(), Mock(), [], [[]], [], root)
                bpy.ops.render.render.assert_called_once_with(write_still=True)
                self.assertEqual(list(Path(root).iterdir()), [previous])
                self.assertEqual(previous.read_text(), "previous frame fixture")

    def test_render_failure_with_a_staged_file_preserves_the_previous_frame(self):
        for result, data in (({"CANCELLED"}, b"partial"), ({"FINISHED"}, b"")):
            with (self.subTest(result=result), tempfile.TemporaryDirectory() as root,
                  patch.object(city, "FRAMES", 1), patch.object(city, "camera_at"),
                  patch.object(city, "set_light_colors"), patch.object(city, "bpy", Mock()) as bpy,
                  contextlib.redirect_stdout(io.StringIO())):
                scene = Mock()
                frame = Path(root) / "f0000.png"
                frame.write_bytes(b"previous")

                def render(write_still):
                    self.assertTrue(write_still)
                    Path(scene.render.filepath).write_bytes(data)
                    return result

                bpy.ops.render.render.side_effect = render
                with self.assertRaisesRegex(OSError, "f0000.png"):
                    city.render_animation(scene, Mock(), [], [[]], [], root)
                self.assertEqual(frame.read_bytes(), b"previous")
                self.assertEqual(Path(scene.render.filepath), frame)
                self.assertEqual(list(Path(root).iterdir()), [frame])

    def test_completed_frame_is_published_at_the_original_cli_filename(self):
        with (tempfile.TemporaryDirectory() as root, patch.object(city, "FRAMES", 1),
              patch.object(city, "bpy", Mock()) as bpy, patch.object(city, "camera_at"),
              patch.object(city, "set_light_colors"), contextlib.redirect_stdout(io.StringIO())):
            scene = Mock()
            def render(write_still):
                self.assertTrue(write_still)
                Path(scene.render.filepath).write_text("frame fixture")
                return {"FINISHED"}
            bpy.ops.render.render.side_effect = render
            city.render_animation(scene, Mock(), [], [[]], [], root)
            frame = Path(root) / "f0000.png"
            self.assertEqual(list(Path(root).iterdir()), [frame])
            self.assertEqual(frame.read_text(), "frame fixture")
            self.assertEqual(Path(scene.render.filepath), frame)
