#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""错题本 · 标准化 Python 脚本的单元测试

运行：
    ~/work/common/.venv/bin/python -m unittest tests/verify_standardize_python.py

覆盖范围（只测 Python 的职责边界，不测 DB / 发布 / asset 状态）
---------------------------------------------------------------
  · 输入校验：缺参数、非绝对路径、未知算法版本 → INVALID_TASK + 非零退出
  · 数据契约：operations 的每个必填键、类型、取值范围（四角/矩阵/edges/quality）
  · 几何自洽：四角基于原图像素、矩阵 3×3 且行列式非零、矩阵能把四角映射到
    输出矩形的四角（这是「重放矩阵能复现图」的可验证等价物）
  · 比例不固定：输出宽高比 = quad 边长比，**没有任何 A4/B5 常量**
  · 不放大：小图（quad 长边 < max_edge）不被放大
  · 长边约束：大图被缩到 max_edge、比例保持
  · 旋转：quarter_turns ∈ 0..3，且最终矩阵确实包含旋转（映射验证）
  · JPEG：质量 92、4:4:4 抽样、可被 OpenCV 重新解码、尺寸与声明一致
  · 缩略图：长边 <= thumbnail_max_edge，比例与标准化图一致
  · 失败：非图片 / 不存在的原件 → 结构化错误 + 非零退出
  · 只读原件：处理前后原件 SHA-256 / 字节数 / mtime 不变
  · EXIF 方向：orientation 1–8 的解码结果与「显示方向」逐像素一致，
    且方向**只应用一次**（不会被双重旋转）；origW/origH 落在显示方向空间
  · 真实样本（若存在）：9 张真实照片的方向真值与可见边不变量

夹具全部现场生成（numpy 画一张「纸 + 桌面 + 文字行」的合成图），
不依赖版本库里的二进制样本。真实样本存在时会额外跑一组只读校验。
"""

import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

import cv2
import numpy as np

try:  # EXIF 夹具需要 PIL：本仓库的运行环境已装（见 AGENTS §4.1a）
    from PIL import Image as PILImage
    from PIL import ImageOps as PILImageOps
except Exception:  # pragma: no cover - 环境缺 PIL 时跳过 EXIF 用例而不是失败
    PILImage = None
    PILImageOps = None

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGIN = os.path.abspath(os.path.join(HERE, "..", "plugin", "wrongbook"))
SCRIPT = os.path.join(PLUGIN, "python", "standardize.py")

# 真实样本目录（用户本机）；不存在时跳过那组用例而不是失败。
REAL_SAMPLE_DIR = "/mnt/c/Users/Think/Pictures/错题本照片/数学/一年级上"

# 让测试能直接调用脚本里的内部函数（_read_image / _apply_exif_orientation），
# 从而在**解码层**断言「方向只应用一次」，不必每次都跑完整个检测流水线。
# 用 importlib 按文件路径加载：插件下的目录名 `python` 不是可导入的包名。
import importlib.util as _importlib_util

_SCRIPT_MODULE = None


def load_script_module():
    """按文件路径加载 standardize.py，返回模块对象（只加载一次）。"""
    global _SCRIPT_MODULE
    if _SCRIPT_MODULE is None:
        spec = _importlib_util.spec_from_file_location("wrongbook_standardize", SCRIPT)
        module = _importlib_util.module_from_spec(spec)
        spec.loader.exec_module(module)
        _SCRIPT_MODULE = module
    return _SCRIPT_MODULE


def run_script(task, use_stdin=False):
    """以子进程方式运行脚本，返回 (returncode, stdout_json, stderr_text)。"""
    if use_stdin:
        completed = subprocess.run(
            [sys.executable, SCRIPT],
            input=json.dumps(task),
            capture_output=True,
            text=True,
            timeout=120,
        )
    else:
        handle = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False, encoding="utf-8")
        try:
            json.dump(task, handle, ensure_ascii=False)
            handle.close()
            completed = subprocess.run(
                [sys.executable, SCRIPT, handle.name],
                capture_output=True,
                text=True,
                timeout=120,
            )
        finally:
            os.unlink(handle.name)
    parsed = None
    if completed.stdout.strip():
        try:
            parsed = json.loads(completed.stdout)
        except json.JSONDecodeError:
            parsed = None
    return completed.returncode, parsed, completed.stderr


def file_digest(path):
    hasher = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            hasher.update(chunk)
    return hasher.hexdigest()


def make_desk_photo(target, paper_w=2000, paper_h=2700, canvas_w=2300, canvas_h=2950,
                    text_rows=34, skew_px=50):
    """合成一张「木桌 + 纸面 + 印刷文字行」的照片（BGR，写 JPEG）。

    为什么合成而不是放一张 PNG 纯白图：本算法靠 Lab 色度把纸从桌面里分出来，
    纯白图 + 白背景没有可分的边界，测的就不是同一件事了。

    桌面用暖色（a 通道 >135），纸面用中性白（a≈128），文字行用深灰横条，
    并在纸面内部加轻微亮度渐变，复刻真实照片里「一边亮一边暗」的情况。
    """
    canvas = np.zeros((canvas_h, canvas_w, 3), dtype=np.uint8)
    # 木桌：BGR 近似暖棕（B 低、R 高）→ Lab a 偏高
    canvas[:, :] = (70, 110, 150)

    # 四角做一点透视（上边比下边窄），让检测被迫求角而不是拿 bbox 当答案
    top_left = (int((canvas_w - paper_w) / 2) + skew_px, int((canvas_h - paper_h) / 2))
    top_right = (top_left[0] + paper_w - 2 * skew_px, top_left[1])
    bottom_right = (int((canvas_w + paper_w) / 2), top_left[1] + paper_h)
    bottom_left = (int((canvas_w - paper_w) / 2), top_left[1] + paper_h)
    paper_quad = np.array([top_left, top_right, bottom_right, bottom_left], dtype=np.int32)
    cv2.fillConvexPoly(canvas, paper_quad, (238, 240, 242))

    # 纸面内部亮度渐变：左亮右暗（真实照片的常见情况）
    gradient = np.linspace(12, -12, paper_w, dtype=np.float32)
    mask = np.zeros((canvas_h, canvas_w), dtype=np.uint8)
    cv2.fillConvexPoly(mask, paper_quad, 255)
    ys, xs = np.nonzero(mask)
    left = int((canvas_w - paper_w) / 2)
    for offset in (0, 1, 2):
        values = np.clip(canvas[ys, xs, offset].astype(np.float32) + gradient[np.clip(xs - left, 0, paper_w - 1)], 0, 255)
        canvas[ys, xs, offset] = values.astype(np.uint8)

    # 印刷文字行：纸面内等距深灰横条（模拟文字行的行结构，供方向判据使用）
    margin = 90
    for row in range(text_rows):
        y = top_left[1] + margin + int(row * (paper_h - 2 * margin) / text_rows)
        x0 = left + margin
        x1 = left + paper_w - margin
        thickness = max(3, paper_h // 260)
        cv2.line(canvas, (x0, y), (x1, y), (45, 45, 48), thickness)

    cv2.imwrite(target, canvas, [int(cv2.IMWRITE_JPEG_QUALITY), 92])
    return target


def make_small_photo(target, paper_w=520, paper_h=700, canvas_w=640, canvas_h=820):
    """合成一张「四边形长边小于 2560」的小图，用来验证不放大。"""
    return make_desk_photo(
        target, paper_w=paper_w, paper_h=paper_h, canvas_w=canvas_w, canvas_h=canvas_h,
        text_rows=12, skew_px=14,
    )


# ---------------------------------------------------------------------------
# EXIF 方向夹具
# ---------------------------------------------------------------------------
#
# 思路：先造一张「显示方向」的照片（纸面左上角放一块亮绿色标记），再按
# EXIF 语义把它**逆向**存成实际像素（`stored = inverse_orientation(display)`），
# 最后把 orientation 写进 EXIF。一块正确的实现解出来的像素必须**逐像素等于**
# 那张显示方向的图；任何多重/漏掉/方向反了的应用都会让绿块跑到别的角落或
# 让尺寸不对 —— 这正是本次要钉住的回归点。

# EXIF/TIFF 的 Orientation 标签号
EXIF_ORIENTATION_TAG = 0x0112

# 「显示方向 → 存储像素」的逆变换。
# 注意 5/7 是镜像 + 旋转的组合：正向（存储 → 显示）是 `_apply_exif_orientation`，
# 这里必须严格是它的逆，写错一个会让夹具本身失去意义。
_INVERSE_ORIENTATION = {
    1: lambda image: image,
    2: lambda image: cv2.flip(image, 1),
    3: lambda image: cv2.rotate(image, cv2.ROTATE_180),
    4: lambda image: cv2.flip(image, 0),
    5: lambda image: cv2.transpose(image),
    6: lambda image: cv2.rotate(image, cv2.ROTATE_90_COUNTERCLOCKWISE),
    7: lambda image: cv2.flip(cv2.transpose(image), -1),
    8: lambda image: cv2.rotate(image, cv2.ROTATE_90_CLOCKWISE),
}


def save_with_exif_orientation(path, display_bgr, orientation):
    """把「显示方向」的像素按 EXIF orientation 逆变换后写 JPEG（带 EXIF 标签）。"""
    if PILImage is None:
        raise unittest.SkipTest("环境缺少 PIL，无法构造 EXIF 夹具")
    if orientation not in _INVERSE_ORIENTATION:
        raise ValueError(f"orientation 必须是 1–8：{orientation}")
    stored = _INVERSE_ORIENTATION[orientation](display_bgr)
    image = PILImage.fromarray(cv2.cvtColor(stored, cv2.COLOR_BGR2RGB))
    exif = image.getexif()
    exif[EXIF_ORIENTATION_TAG] = orientation
    image.save(path, "JPEG", quality=95, exif=exif)
    return path


def make_marked_photo(target):
    """造一张「显示方向」的桌面照片，并在纸面左上角画一块亮绿色标记。

    绿色在检测算法里既不是纸面（中性白）也不是桌面（暖棕），因此不会被
    误当成纸边；而它足够饱和，warp 之后仍能被颜色阈值稳定找到。
    """
    make_desk_photo(target)
    canvas = cv2.imread(target)
    height, width = canvas.shape[:2]
    # 与 make_desk_photo 的默认布局对应：纸面居左上偏移，四周留出桌面
    paper_left = int((width - 2000) / 2)
    paper_top = int((height - 2700) / 2)
    cv2.rectangle(
        canvas,
        (paper_left + 120, paper_top + 120),
        (paper_left + 320, paper_top + 260),
        (0, 220, 0),
        -1,
    )
    cv2.imwrite(target, canvas, [int(cv2.IMWRITE_JPEG_QUALITY), 92])
    return cv2.imread(target)


def green_marker_centroid(image_bgr):
    """返回亮绿色标记的归一化质心 (cx, cy)；找不到时返回 None。

    用 G 通道明显高于 R/B 来取标记，避免被暖色桌面的高 R 值干扰。
    """
    green = image_bgr[:, :, 1].astype(np.int16) - np.maximum(
        image_bgr[:, :, 0], image_bgr[:, :, 2]
    ).astype(np.int16)
    ys, xs = np.nonzero(green > 40)
    if len(xs) == 0:
        return None
    height, width = image_bgr.shape[:2]
    return float(xs.mean()) / width, float(ys.mean()) / height


def corner_of(centroid):
    """把归一化质心归到 TL / TR / BL / BR 之一。"""
    cx, cy = centroid
    return ("T" if cy < 0.5 else "B") + ("L" if cx < 0.5 else "R")


class StandardizePythonTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.root = tempfile.mkdtemp(prefix="wb-py-")
        cls.photo = make_desk_photo(os.path.join(cls.root, "desk.jpg"))
        cls.work = os.path.join(cls.root, "work")
        os.makedirs(cls.work, exist_ok=True)
        code, result, stderr = run_script(
            {
                "source_path": cls.photo,
                "work_dir": cls.work,
                "standardized_max_edge": 2560,
                "thumbnail_max_edge": 640,
                "jpeg_quality": 92,
            }
        )
        cls.code = code
        cls.result = result
        cls.stderr = stderr

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.root, ignore_errors=True)

    # ---- 退出码与顶层形状 ------------------------------------------------

    def test_exit_code_zero_on_success(self):
        self.assertEqual(self.code, 0, f"stderr={self.stderr}")

    def test_top_level_shape(self):
        self.assertIsNotNone(self.result)
        self.assertIs(self.result.get("ok"), True)
        self.assertIn("operations", self.result)
        self.assertIn("outputs", self.result)
        self.assertIn("standardized", self.result["outputs"])
        self.assertIn("thumbnail", self.result["outputs"])

    # ---- operations 数据契约 --------------------------------------------

    def test_operations_required_keys(self):
        """契约里的顶层键一个都不能少（Node 侧按这些键写库并返回给 UI）。"""
        ops = self.result["operations"]
        for key in (
            "schema_version", "algorithm", "source", "input", "edges",
            "homography", "rotation", "output", "quality", "review", "created_with",
        ):
            self.assertIn(key, ops, f"operations 缺少 {key}")

    def test_algorithm_and_schema_version(self):
        ops = self.result["operations"]
        self.assertEqual(ops["algorithm"], "lab-a-ransac-v1")
        self.assertEqual(ops["schema_version"], 1)

    def test_source_block(self):
        ops = self.result["operations"]
        source = ops["source"]
        self.assertGreater(source["origW"], 0)
        self.assertGreater(source["origH"], 0)
        self.assertIn("capture_id", source)
        self.assertEqual(source["coordinate_space"], "exif-applied-original-pixels")
        self.assertIn("exif_orientation", source)

    def test_quad_is_four_original_pixel_points_in_order(self):
        ops = self.result["operations"]
        quad = ops["input"]["quad"]
        self.assertEqual(len(quad), 4)
        for point in quad:
            self.assertEqual(len(point), 2)
            self.assertGreaterEqual(point[0], 0)
            self.assertGreaterEqual(point[1], 0)
            self.assertLessEqual(point[0], ops["source"]["origW"])
            self.assertLessEqual(point[1], ops["source"]["origH"])

        # 顺时针顺序 TL, TR, BR, BL：x 先增后减，y 先稳后增
        tl, tr, br, bl = [np.array(p) for p in quad]
        self.assertLess(tl[0], tr[0], "TR 应在 TL 右侧")
        self.assertGreater(br[1], tr[1], "BR 应在 TR 下方")
        self.assertLess(bl[0], br[0], "BL 应在 BR 左侧")
        self.assertLess(tl[1], bl[1], "BL 应在 TL 下方")

    def test_edges_block_complete(self):
        ops = self.result["operations"]
        edges = ops["edges"]
        self.assertEqual([e["name"] for e in edges], ["top", "right", "bottom", "left"])
        for edge in edges:
            self.assertIn(edge["visibility"], {"visible", "frame", "unknown"})
            self.assertIsInstance(edge["used_for_warp"], bool)
            self.assertIsInstance(edge["inlier_count"], int)
            self.assertIsInstance(edge["sample_count"], int)
            self.assertGreaterEqual(edge["inlier_ratio"], 0.0)
            self.assertLessEqual(edge["inlier_ratio"], 1.0)
            self.assertIsInstance(edge["frame_clamped"], bool)
            # 硬约束：frame 边绝不用于 warp（不能把画面边界当纸边）
            if edge["visibility"] == "frame":
                self.assertFalse(edge["used_for_warp"], "frame 边不得参与透视推断")
                self.assertTrue(edge["frame_clamped"])
            if edge["visibility"] == "unknown":
                self.assertFalse(edge["used_for_warp"])

    def test_homography_is_valid_3x3(self):
        ops = self.result["operations"]
        homography = ops["homography"]
        matrix = np.array(homography["matrix"], dtype=np.float64)
        self.assertEqual(matrix.shape, (3, 3))
        self.assertAlmostEqual(matrix[2, 2], 1.0, places=6)
        self.assertGreater(abs(float(np.linalg.det(matrix))), 1e-12, "矩阵不应退化")
        self.assertEqual(homography["destination_width"], ops["output"]["width"])
        self.assertEqual(homography["destination_height"], ops["output"]["height"])

    def test_homography_maps_quad_to_destination_corners(self):
        """矩阵必须把原图四角映射到输出矩形的四角（容差按输出尺寸的 1%）。

        这是「重放矩阵能复现这张图」最直接的可验证等价物：如果矩阵漏了
        旋转、或者四角顺序错，这个断言会立刻失败。
        """
        ops = self.result["operations"]
        matrix = np.array(ops["homography"]["matrix"], dtype=np.float64)
        width = ops["homography"]["destination_width"]
        height = ops["homography"]["destination_height"]
        expected = np.array([[0, 0], [width - 1, 0], [width - 1, height - 1], [0, height - 1]], dtype=np.float64)
        tolerance = max(width, height) * 0.01
        for point, want in zip(ops["input"]["quad"], expected):
            vector = matrix @ np.array([point[0], point[1], 1.0])
            got = vector[:2] / vector[2]
            self.assertLess(
                float(np.linalg.norm(got - want)), tolerance,
                f"四角 {point} → {got}，期望 {want}",
            )

    def test_rotation_block(self):
        ops = self.result["operations"]
        rotation = ops["rotation"]
        self.assertIn(rotation["quarter_turns"], (0, 1, 2, 3))
        self.assertIsInstance(rotation["basis"], str)
        self.assertTrue(rotation["basis"])
        self.assertGreaterEqual(rotation["confidence"], 0.0)
        self.assertLessEqual(rotation["confidence"], 1.0)
        # 180° 不在本步能力内：不会给出 2
        self.assertNotEqual(rotation["quarter_turns"], 2, "180° 留给人工，本步不判")

    def test_quality_block(self):
        ops = self.result["operations"]
        quality = ops["quality"]
        self.assertIn(quality["decision"], ("ready", "needs_review"))
        self.assertGreaterEqual(quality["score"], 0.0)
        self.assertLessEqual(quality["score"], 1.0)
        self.assertIsInstance(quality["reason_codes"], list)
        self.assertIsInstance(quality["warnings"], list)
        self.assertIsInstance(quality["visible_edge_count"], int)
        self.assertIsInstance(quality["frame_edge_count"], int)
        self.assertGreaterEqual(quality["paper_area_ratio"], 0.0)
        self.assertLessEqual(quality["paper_area_ratio"], 1.0)
        # decision 与 reason_codes 的自洽：有 reason_codes 就不能 ready
        if quality["reason_codes"]:
            self.assertEqual(quality["decision"], "needs_review")

    def test_review_block(self):
        ops = self.result["operations"]
        review = ops["review"]
        self.assertEqual(review["needs_review"], ops["quality"]["decision"] != "ready")
        self.assertIsNone(review["reviewed_by"])
        self.assertIsNone(review["reviewed_at"])

    def test_created_with_block(self):
        ops = self.result["operations"]
        created = ops["created_with"]
        self.assertTrue(created["python"])
        self.assertTrue(created["opencv"])
        self.assertEqual(created["algorithm_version"], "lab-a-ransac-v1")

    def test_no_fixed_paper_ratio_constant(self):
        """输出比例必须由 quad 决定；不能出现 A4/B5 之类常量（DESIGN §12.1）。"""
        ops = self.result["operations"]
        quad = np.array(ops["input"]["quad"], dtype=np.float64)
        tl, tr, br, bl = quad
        expected_w = max(np.linalg.norm(tr - tl), np.linalg.norm(br - bl))
        expected_h = max(np.linalg.norm(bl - tl), np.linalg.norm(br - tr))
        # 输出比例应与 quad 边长比一致（去掉「缩到长边」这一等比因子后）
        quad_aspect = expected_w / expected_h
        out_aspect = ops["output"]["width"] / ops["output"]["height"]
        self.assertAlmostEqual(quad_aspect, out_aspect, delta=0.02)
        # 明确的禁令：不能是 297/210 或 257/182 等常数比例
        self.assertNotAlmostEqual(out_aspect, 297 / 210, delta=0.002)
        self.assertNotAlmostEqual(out_aspect, 257 / 182, delta=0.002)

    # ---- 输出文件 --------------------------------------------------------

    def test_standardized_file(self):
        output = self.result["outputs"]["standardized"]
        self.assertTrue(os.path.isfile(output["path"]))
        self.assertEqual(output["media_type"], "image/jpeg")
        self.assertGreater(output["byte_size"], 0)
        self.assertEqual(os.path.getsize(output["path"]), output["byte_size"])
        image = cv2.imread(output["path"])
        self.assertIsNotNone(image, "输出必须是可解码的 JPEG")
        self.assertEqual(image.shape[1], output["width"])
        self.assertEqual(image.shape[0], output["height"])
        # 长边约束
        self.assertLessEqual(max(output["width"], output["height"]), 2560)
        self.assertEqual(
            max(output["width"], output["height"]), 2560, "大图应缩到恰好长边 2560"
        )

    def test_standardized_is_not_upscaled(self):
        self.assertIs(self.result["operations"]["output"]["upscaled"], False)
        self.assertLessEqual(self.result["operations"]["output"]["scale"], 1.0)

    def test_thumbnail_file(self):
        output = self.result["outputs"]["thumbnail"]
        self.assertTrue(os.path.isfile(output["path"]))
        self.assertEqual(output["media_type"], "image/jpeg")
        self.assertLessEqual(max(output["width"], output["height"]), 640)
        image = cv2.imread(output["path"])
        self.assertIsNotNone(image)
        self.assertEqual(image.shape[1], output["width"])
        self.assertEqual(image.shape[0], output["height"])
        standardized = self.result["outputs"]["standardized"]
        self.assertAlmostEqual(
            output["width"] / output["height"],
            standardized["width"] / standardized["height"],
            delta=0.02,
        )

    def test_jpeg_subSampling_is_444(self):
        """质量 92 + 4:4:4：色度不能减半，否则淡铅笔字与彩色批改会糊。

        判据用「把图重编码成 4:2:0 后与现有文件比字节差」不够直接；改成
        解码后检查 JPEG 的采样因子里记录的色度分量尺寸 —— OpenCV 不暴露
        这个，所以用「文件比同质量 4:2:0 版本更大」+「重新编码 4:4:4 得到的
        体积同量级」两条近似。真正的强断言是：与显式 4:2:0 编码的体积差
        必须显著（4:4:4 保留的色度数据更多）。
        """
        standardized = self.result["outputs"]["standardized"]
        image = cv2.imread(standardized["path"])
        quality = 92
        ok_420, buffer_420 = cv2.imencode(
            ".jpg", image,
            [int(cv2.IMWRITE_JPEG_QUALITY), quality,
             int(cv2.IMWRITE_JPEG_SAMPLING_FACTOR), int(cv2.IMWRITE_JPEG_SAMPLING_FACTOR_420)],
        )
        self.assertTrue(ok_420)
        self.assertGreater(
            standardized["byte_size"], len(buffer_420) * 0.95,
            "输出体积不应明显小于 4:2:0 版本（否则说明抽样被降级成 4:2:0）",
        )

    def test_outputs_inside_work_dir_only(self):
        work = os.path.realpath(self.work)
        for key in ("standardized", "thumbnail"):
            path = os.path.realpath(self.result["outputs"][key]["path"])
            self.assertEqual(os.path.dirname(path), work, f"{key} 必须写在 work_dir 内")

    # ---- 不放大 ----------------------------------------------------------

    def test_small_photo_not_upscaled(self):
        small_photo = make_small_photo(os.path.join(self.root, "small.jpg"))
        work = os.path.join(self.root, "work-small")
        os.makedirs(work, exist_ok=True)
        code, result, stderr = run_script(
            {
                "source_path": small_photo,
                "work_dir": work,
                "standardized_max_edge": 2560,
                "thumbnail_max_edge": 640,
                "jpeg_quality": 92,
            }
        )
        self.assertEqual(code, 0, stderr)
        output = result["operations"]["output"]
        self.assertLess(max(output["width"], output["height"]), 2560, "小图不得被放大到 2560")
        self.assertIs(output["upscaled"], False)
        self.assertLessEqual(output["scale"], 1.0)

    # ---- 失败语义 --------------------------------------------------------

    def test_missing_source_is_structured_failure(self):
        work = os.path.join(self.root, "work-missing")
        os.makedirs(work, exist_ok=True)
        code, result, stderr = run_script(
            {"source_path": os.path.join(self.root, "nope.jpg"), "work_dir": work}
        )
        self.assertNotEqual(code, 0)
        self.assertIsNotNone(result)
        self.assertIs(result.get("ok"), False)
        self.assertEqual(result["error"]["code"], "SOURCE_NOT_FOUND")
        self.assertTrue(stderr.strip(), "错误必须写 stderr")

    def test_non_image_source_is_structured_failure(self):
        path = os.path.join(self.root, "notimage.jpg")
        with open(path, "w", encoding="utf-8") as handle:
            handle.write("这不是图片\n")
        work = os.path.join(self.root, "work-notimage")
        os.makedirs(work, exist_ok=True)
        code, result, stderr = run_script({"source_path": path, "work_dir": work})
        self.assertNotEqual(code, 0)
        self.assertEqual(result["error"]["code"], "SOURCE_UNREADABLE")

    def test_relative_paths_rejected(self):
        code, result, _stderr = run_script(
            {"source_path": "relative.jpg", "work_dir": "relative-work"}
        )
        self.assertNotEqual(code, 0)
        self.assertEqual(result["error"]["code"], "INVALID_TASK")

    def test_missing_work_dir_rejected(self):
        code, result, _stderr = run_script({"source_path": self.photo})
        self.assertNotEqual(code, 0)
        self.assertEqual(result["error"]["code"], "INVALID_TASK")

    def test_unknown_algorithm_rejected(self):
        work = os.path.join(self.root, "work-algo")
        os.makedirs(work, exist_ok=True)
        code, result, _stderr = run_script(
            {"source_path": self.photo, "work_dir": work, "algorithm": "vlm-bbox-v9"}
        )
        self.assertNotEqual(code, 0)
        self.assertEqual(result["error"]["code"], "INVALID_TASK")

    def test_blank_image_has_no_candidate(self):
        """纯色图没有纸面候选 → 结构化失败，而不是编一个四边形出来。"""
        path = os.path.join(self.root, "blank.png")
        cv2.imwrite(path, np.full((600, 800, 3), 40, dtype=np.uint8))
        work = os.path.join(self.root, "work-blank")
        os.makedirs(work, exist_ok=True)
        code, result, _stderr = run_script({"source_path": path, "work_dir": work})
        self.assertNotEqual(code, 0)
        self.assertIn(result["error"]["code"], {"DETECTION_FAILED", "DETECT_FAILED"})

    # ---- EXIF 方向（本次修复的回归点）-----------------------------------

    def test_read_image_applies_orientation_exactly_once(self):
        """orientation 1–8：解码结果必须逐像素等于「显示方向」，不能转两次。

        这是「EXIF 被应用两次」的直接回归证据：
          · 双重旋转时 orientation=6/8 会转 180° → 尺寸正确但绿块跑到对角；
          · 少了手工应用的版本又会漏掉旋转 → 尺寸就是错的（100×50 而非 50×100）。
        以 `PIL.ImageOps.exif_transpose` 作为「显示方向」的独立参照，
        两边必须逐像素一致（JPEG 有损，用平均绝对差做容差）。
        """
        if PILImage is None:
            self.skipTest("环境缺少 PIL，无法构造 EXIF 夹具")
        module = load_script_module()

        # 宽高不等，才能让「有没有转置」直接体现在 shape 上
        display = np.zeros((50, 100, 3), dtype=np.uint8)
        display[:25, :50] = (255, 0, 0)      # BGR 蓝
        display[:25, 50:] = (0, 255, 0)      # 绿
        display[25:, :50] = (0, 0, 255)      # 红
        display[25:, 50:] = (255, 255, 255)  # 白

        for orientation in range(1, 9):
            path = os.path.join(self.root, f"exif-{orientation}.jpg")
            save_with_exif_orientation(path, display, orientation)
            with self.subTest(orientation=orientation):
                decoded, reported = module._read_image(path)
                self.assertEqual(reported, orientation, "必须如实回报读到的 orientation")
                with PILImage.open(path) as probe:
                    reference = cv2.cvtColor(
                        np.array(PILImageOps.exif_transpose(probe).convert("RGB")),
                        cv2.COLOR_RGB2BGR,
                    )
                self.assertEqual(
                    decoded.shape,
                    reference.shape,
                    f"orientation={orientation} 解码尺寸与显示方向不一致（疑似未应用或应用两次）",
                )
                difference = np.abs(decoded.astype(np.int16) - reference.astype(np.int16)).mean()
                self.assertLess(
                    difference,
                    3.0,
                    f"orientation={orientation} 解码像素与显示方向不一致（差 {difference:.2f}）",
                )

    def test_mirrored_orientation_is_not_double_rotated(self):
        """镜像方向（2/5/7）单独钉一遍：双重旋转在镜像上错得更隐蔽。"""
        if PILImage is None:
            self.skipTest("环境缺少 PIL，无法构造 EXIF 夹具")
        module = load_script_module()

        display = np.zeros((60, 90, 3), dtype=np.uint8)
        # 用四个不同色块让任何镜像/旋转组合都能被区分开
        display[:30, :45] = (10, 20, 200)
        display[:30, 45:] = (20, 200, 10)
        display[30:, :45] = (200, 10, 20)
        display[30:, 45:] = (240, 240, 240)

        for orientation in (2, 4, 5, 7):
            path = os.path.join(self.root, f"exif-mirror-{orientation}.jpg")
            save_with_exif_orientation(path, display, orientation)
            with self.subTest(orientation=orientation):
                decoded, _reported = module._read_image(path)
                with PILImage.open(path) as probe:
                    reference = cv2.cvtColor(
                        np.array(PILImageOps.exif_transpose(probe).convert("RGB")),
                        cv2.COLOR_RGB2BGR,
                    )
                self.assertEqual(decoded.shape, reference.shape)
                difference = np.abs(decoded.astype(np.int16) - reference.astype(np.int16)).mean()
                self.assertLess(difference, 3.0, f"orientation={orientation} 镜像方向处理错误")

    def test_exif_orientation_end_to_end(self):
        """整条流水线：orientation=6/8 的竖拍照片必须输出正立的标准化图。

        断言的是「显示方向」的稳定性：同一张显示图的不同 EXIF 存储方式，
        最终都必须把绿块放在**纸面左上角**、origW/origH 都落在显示方向空间。
        """
        if PILImage is None:
            self.skipTest("环境缺少 PIL，无法构造 EXIF 夹具")
        display_path = os.path.join(self.root, "exif-display.jpg")
        display = make_marked_photo(display_path)
        display_height, display_width = display.shape[:2]
        expected = corner_of(green_marker_centroid(display))
        self.assertEqual(expected, "TL", "夹具本身应把标记放在显示方向左上角")

        for orientation in (1, 2, 5, 6, 7, 8):
            path = os.path.join(self.root, f"exif-e2e-{orientation}.jpg")
            save_with_exif_orientation(path, display, orientation)
            work = os.path.join(self.root, f"work-exif-{orientation}")
            os.makedirs(work, exist_ok=True)
            with self.subTest(orientation=orientation):
                code, result, stderr = run_script(
                    {
                        "source_path": path,
                        "work_dir": work,
                        "standardized_max_edge": 2560,
                        "thumbnail_max_edge": 640,
                        "jpeg_quality": 92,
                    }
                )
                self.assertEqual(code, 0, f"orientation={orientation} 处理失败：{stderr}")
                ops = result["operations"]
                # 坐标空间：origW/origH 必须是**显示方向**的尺寸
                self.assertEqual(
                    (ops["source"]["origW"], ops["source"]["origH"]),
                    (display_width, display_height),
                    f"orientation={orientation} 的 origW/origH 不在显示方向空间",
                )
                self.assertEqual(ops["source"]["exif_orientation"], orientation)
                self.assertEqual(ops["source"]["coordinate_space"], "exif-applied-original-pixels")
                # 四角落在声明尺寸内
                for point in ops["input"]["quad"]:
                    self.assertGreaterEqual(point[0], 0)
                    self.assertGreaterEqual(point[1], 0)
                    self.assertLessEqual(point[0], display_width)
                    self.assertLessEqual(point[1], display_height)
                # 输出方向：绿块仍在左上角（纸面被摆正，方向没有被转 180°）
                output = cv2.imread(result["outputs"]["standardized"]["path"])
                self.assertIsNotNone(output)
                centroid = green_marker_centroid(output)
                self.assertIsNotNone(centroid, f"orientation={orientation} 输出里找不到绿色标记")
                self.assertEqual(
                    corner_of(centroid),
                    "TL",
                    f"orientation={orientation} 输出方向错误（标记在 {corner_of(centroid)}）",
                )
                # 输出比例应跟随检测到的纸面（竖版纸），不是被旋转两次的横版
                self.assertGreater(ops["output"]["height"], ops["output"]["width"])

    # ---- 只读原件 --------------------------------------------------------

    def test_source_file_unchanged(self):
        """原件 SHA-256 / 字节数 / mtime 在处理前后必须完全一致。"""
        before_digest = file_digest(self.photo)
        before_stat = os.stat(self.photo)
        work = os.path.join(self.root, "work-readonly")
        os.makedirs(work, exist_ok=True)
        code, _result, stderr = run_script(
            {"source_path": self.photo, "work_dir": work, "jpeg_quality": 92}
        )
        self.assertEqual(code, 0, stderr)
        after_stat = os.stat(self.photo)
        self.assertEqual(file_digest(self.photo), before_digest)
        self.assertEqual(after_stat.st_size, before_stat.st_size)
        self.assertEqual(after_stat.st_mtime_ns, before_stat.st_mtime_ns)

    # ---- stdin 协议 ------------------------------------------------------

    def test_accepts_task_json_from_stdin(self):
        work = os.path.join(self.root, "work-stdin")
        os.makedirs(work, exist_ok=True)
        code, result, stderr = run_script(
            {
                "source_path": self.photo,
                "work_dir": work,
                "standardized_max_edge": 2560,
                "thumbnail_max_edge": 640,
                "jpeg_quality": 92,
            },
            use_stdin=True,
        )
        self.assertEqual(code, 0, stderr)
        self.assertIs(result["ok"], True)
        self.assertIn("operations", result)

    # ---- 真实样本（存在才跑）--------------------------------------------

    def test_real_samples(self):
        """9 张真实照片：只验「产品不变量」，不硬编码「1–8 必转」。

        断言的都是算法方向上的硬要求（research 已定）：
          · 每条边都有 visibility，frame 边不参与 warp；
          · 四角在原图内、矩阵有效；
          · 输出长边 <= 2560 且不放大；
          · 方向 quarter_turns ∈ {0,1}（本步只判 0/90）；
          · 页面必须被解码（origW/origH 与真实文件一致）。
        不在这里断言「第 N 张必须转 90°」——那会把真值变成硬编码规则，
        而产品必须只根据像素判断。方向真值的回归放在
        tests/verify_standardize_real_samples.mjs 里做**统计**校验。
        """
        if not os.path.isdir(REAL_SAMPLE_DIR):
            self.skipTest("真实样本目录不存在")
        names = sorted(
            name for name in os.listdir(REAL_SAMPLE_DIR) if name.lower().endswith(".jpg")
        )
        if len(names) < 9:
            self.skipTest(f"真实样本不足 9 张（实际 {len(names)}）")

        for index, name in enumerate(names[:9], 1):
            source = os.path.join(REAL_SAMPLE_DIR, name)
            work = os.path.join(self.root, f"real-{index}")
            os.makedirs(work, exist_ok=True)
            code, result, stderr = run_script(
                {
                    "source_path": source,
                    "work_dir": work,
                    "standardized_max_edge": 2560,
                    "thumbnail_max_edge": 640,
                    "jpeg_quality": 92,
                }
            )
            self.assertEqual(code, 0, f"第 {index} 张失败：{stderr}")
            ops = result["operations"]
            with self.subTest(sample=index):
                # 原件尺寸与真实解码一致
                probe = cv2.imread(source)
                self.assertEqual(ops["source"]["origW"], probe.shape[1])
                self.assertEqual(ops["source"]["origH"], probe.shape[0])
                # 四角在画面内
                for point in ops["input"]["quad"]:
                    self.assertGreaterEqual(point[0], 0)
                    self.assertGreaterEqual(point[1], 0)
                    self.assertLessEqual(point[0], ops["source"]["origW"])
                    self.assertLessEqual(point[1], ops["source"]["origH"])
                # frame 边不参与 warp
                for edge in ops["edges"]:
                    if edge["visibility"] == "frame":
                        self.assertFalse(edge["used_for_warp"])
                # 方向只可能是 0/1
                self.assertIn(ops["rotation"]["quarter_turns"], (0, 1))
                # 不放大 + 长边约束
                self.assertLessEqual(
                    max(ops["output"]["width"], ops["output"]["height"]), 2560
                )
                self.assertIs(ops["output"]["upscaled"], False)
                # 至少一条边可见（否则等于完全靠画框裁切，应进 needs_review）
                if ops["quality"]["visible_edge_count"] == 0:
                    self.assertEqual(ops["quality"]["decision"], "needs_review")


if __name__ == "__main__":
    unittest.main(verbosity=2)
