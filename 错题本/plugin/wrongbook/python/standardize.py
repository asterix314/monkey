#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""错题本 · 卷面标准化（DESIGN §10.3 / §12 / §12.1 / §12.2）

职责边界（严格，不要越界）
--------------------------
Python 只做**图像**：
  · 只读解码原件，应用 EXIF 方向；
  · Lab 色度 a 通道 + 形态学 + 最大连通域找纸面候选；
  · 上下边按列取 mask 首/末行、左右边按行取首/末列，逐边 RANSAC 直线拟合；
  · 相邻边求交得四角，按可见性给出质量判据；
  · 由 quad 边长算输出宽高（**禁止 A4/B5 常量、禁止按已知比例拉伸**）；
  · 3×3 homography、0/90 印刷文字投影判方向（180° 不猜，留给人工）；
  · 写临时 standardized / thumbnail（JPEG，4:4:4）。

Python **不**做：连数据库、决定 asset 是否 ready、发布最终路径、猜 180°。
stdout 只输出**一个**结果 JSON；错误写 stderr 并非零退出。

调用协议
--------
`python standardize.py <task.json>` 或经 stdin 传同一个 JSON：

    {
      "source_path": "/abs/original.jpg",        # 只读
      "work_dir":    "/abs/tmp/job-id",           # 本任务私有临时目录
      "standardized_max_edge": 2560,
      "thumbnail_max_edge": 640,
      "jpeg_quality": 92,
      "algorithm": "lab-a-ransac-v1"
    }

stdout：

    {"ok": true,
     "operations": {...},          # 见 standardize-service.js 的数据契约
     "outputs": {"standardized": {...}, "thumbnail": {...}}}

失败时 stdout 也输出 `{"ok": false, "error": {"code": ..., "message": ...}}`，
**同时**以非零码退出：Node 侧以退出码为准，stdout 只是诊断补充。
"""

import json
import os
import sys
import traceback

import cv2
import numpy as np

ALGORITHM = "lab-a-ransac-v1"

# ---- 检测常量（对应 docs/research §六 的已实测基线，不要随手改）-----------
# 检测画布的长边：原图缩到约 1000px 再算 mask，坐标最后映射回原图。
# 太小（如 600）会让 9×9/25×25 的形态学核相对过大，纸面边缘被吃掉。
DETECT_LONG_EDGE = 1000.0
# Lab 色度 a 通道：纸≈128、木桌≈138–144，所以 a<135 能分开。
# L>120 排除阴影与深色桌面。这两条是实测得出的，不是调参起点。
MASK_A_MAX = 135
MASK_L_MIN = 120
# 形态学：open 9×9 去噪点，close 25×25 补纸面内部（印刷字、铅笔画造成的洞）。
MORPH_OPEN = 9
MORPH_CLOSE = 25
# 纸面候选至少占画面的比例；小于它的连通域不是一张纸。
MIN_PAPER_AREA_RATIO = 0.15
# RANSAC 直线拟合：阈值按检测画布像素给（缩到 1000 长边后 3px 约等于
# 原图 9px，对 3–4mm 的纸边抖动足够），迭代次数取工程常用值。
RANSAC_THRESHOLD_PX = 3.0
RANSAC_MAX_ITER = 200
# 一条边至少要有多少个采样点才尝试拟合（少于此无法区分「直线」与「两个点」）。
MIN_EDGE_SAMPLES = 20
# 判定「贴画框」的容差（检测画布像素）：边界点落在画面边缘 N px 内即视为
# 纸边被画面裁掉。这类边**不可外推**（DESIGN §12.2 第 1 条 / research §可见边）。
FRAME_TOLERANCE_PX = 4.0
# 可见边的内点率门槛。低于它的边视为「没有真实边缘支持」。
MIN_INLIER_RATIO = 0.35

class StandardizeError(Exception):
    """带错误码的失败，由 main() 转成 JSON + 非零退出。"""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


# ---------------------------------------------------------------------------
# 基础工具
# ---------------------------------------------------------------------------


def _require_number(payload, key, default=None, minimum=None):
    value = payload.get(key, default)
    if value is None:
        raise StandardizeError("INVALID_TASK", f"缺少参数：{key}")
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise StandardizeError("INVALID_TASK", f"参数 {key} 必须是数字")
    if minimum is not None and value < minimum:
        raise StandardizeError("INVALID_TASK", f"参数 {key} 不能小于 {minimum}")
    return value


def _order_quad(points):
    """把四个点排成 TL, TR, BR, BL（顺时针）。

    用「和最小=TL、和最大=BR、差最小=TR、差最大=BL」这个经典分法。
    它要求四边形接近轴对齐（斜拍 30–40° 内都成立），本项目的手机拍摄满足；
    超出这个范围时质量判据会把结果压到 needs_review，而不是静默错位。
    """
    quad = np.asarray(points, dtype=np.float64).reshape(4, 2)
    sums = quad.sum(axis=1)
    diffs = np.diff(quad, axis=1).ravel()  # y - x
    return np.array(
        [
            quad[np.argmin(sums)],  # TL: x+y 最小
            quad[np.argmin(diffs)],  # TR: y-x 最小
            quad[np.argmax(sums)],  # BR: x+y 最大
            quad[np.argmax(diffs)],  # BL: y-x 最大
        ],
        dtype=np.float64,
    )


def _line_through(p1, p2):
    """两点式 → 齐次直线 (a, b, c)，满足 ax + by + c = 0。"""
    x1, y1 = float(p1[0]), float(p1[1])
    x2, y2 = float(p2[0]), float(p2[1])
    a = y1 - y2
    b = x2 - x1
    c = x1 * y2 - x2 * y1
    norm = float(np.hypot(a, b))
    if norm < 1e-9:
        raise StandardizeError("DETECTION_FAILED", "直线退化：相邻采样点重合")
    return np.array([a / norm, b / norm, c / norm], dtype=np.float64)


def _intersect(line1, line2):
    """两条齐次直线的交点（齐次坐标叉积）。平行时返回 None。"""
    point = np.cross(line1, line2)
    if abs(point[2]) < 1e-9:
        return None
    return np.array([point[0] / point[2], point[1] / point[2]], dtype=np.float64)


def _fit_ransac_line(points):
    """RANSAC 风格直线拟合 + 最小二乘精修。

    为什么不用 cv2.fitLine 的 DIST_L2：它对离群点没有抵抗力，而纸边采样点里
    必然混有「mask 鼓包」的位置（印刷字贴边、手指压边）。RANSAC 用内点数
    直接给出质量判据，这正是 DESIGN §12.2 要的「各边是否有真实边缘支持」。

    @returns (line, inlier_mask, rms) 或 None（点太少/全退化）
    """
    pts = np.asarray(points, dtype=np.float64).reshape(-1, 2)
    n = pts.shape[0]
    if n < 2:
        return None
    # 点太少时 RANSAC 的两点采样几乎必然抽到相邻点，退化成「沿着边界走」，
    # 内点率会虚高；这种情况直接按全点最小二乘 + 低内点率处理。
    best_mask = None
    best_count = -1
    rng = np.random.default_rng(20261130)  # 固定种子：同一张图结果可复现
    iterations = min(RANSAC_MAX_ITER, max(20, n * 4))
    if n >= 3:
        for _ in range(iterations):
            idx = rng.choice(n, size=2, replace=False)
            line = _line_through(pts[idx[0]], pts[idx[1]])
            if line is None:
                continue
            distances = np.abs(pts @ line[:2] + line[2])
            mask = distances <= RANSAC_THRESHOLD_PX
            count = int(mask.sum())
            if count > best_count:
                best_count = count
                best_mask = mask
    if best_mask is None or best_count < 2:
        best_mask = np.ones(n, dtype=bool)

    # 内点上做最小二乘精修（总最小二乘，对近垂直的边也稳）
    inliers = pts[best_mask]
    if inliers.shape[0] >= 2:
        mean = inliers.mean(axis=0)
        centered = inliers - mean
        # 协方差最小特征向量 = 法向
        _, _, vh = np.linalg.svd(centered, full_matrices=False)
        normal = vh[-1]
        c = -float(normal @ mean)
        norm = float(np.hypot(normal[0], normal[1]))
        line = np.array([normal[0] / norm, normal[1] / norm, c / norm], dtype=np.float64)
    else:
        line = _line_through(pts[best_mask][0], pts[best_mask][1])

    distances = np.abs(pts @ line[:2] + line[2])
    final_mask = distances <= RANSAC_THRESHOLD_PX
    # 精修后内点数可能变多（初始内点集外的点现在也落进阈值），以精修结果为准
    rms = float(np.sqrt(np.mean(distances[final_mask] ** 2))) if final_mask.any() else float("inf")
    return line, final_mask, rms


# ---------------------------------------------------------------------------
# 检测：纸面 mask → 逐边采样 → RANSAC 拟合 → 四角
# ---------------------------------------------------------------------------


def _paper_mask(image_bgr, long_edge=DETECT_LONG_EDGE):
    """在缩小的检测画布上算纸面 mask。

    @returns (mask, scale) scale 是「原图坐标 = 检测坐标 / scale」
    """
    height, width = image_bgr.shape[:2]
    scale = long_edge / float(max(height, width))
    # 只在缩小时重采样：原图本来就小于 long_edge 时保持 1:1，避免先放大再缩小
    if scale < 1.0:
        small = cv2.resize(
            image_bgr,
            (max(1, int(round(width * scale))), max(1, int(round(height * scale)))),
            interpolation=cv2.INTER_AREA,
        )
    else:
        scale = 1.0
        small = image_bgr

    lab = cv2.cvtColor(small, cv2.COLOR_BGR2LAB)
    lightness = lab[:, :, 0]
    a_channel = lab[:, :, 1]

    mask = ((a_channel < MASK_A_MAX) & (lightness > MASK_L_MIN)).astype(np.uint8) * 255
    mask = cv2.morphologyEx(mask, cv2.MORPH_OPEN, np.ones((MORPH_OPEN, MORPH_OPEN), np.uint8))
    mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, np.ones((MORPH_CLOSE, MORPH_CLOSE), np.uint8))

    # 最大连通域 = 纸面候选。取不到或面积过小都不是「检测失败」，而是没有候选。
    contours, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not contours:
        return None, scale, small

    contour = max(contours, key=cv2.contourArea)
    paper = np.zeros_like(mask)
    cv2.drawContours(paper, [contour], -1, 255, thickness=cv2.FILLED)
    area_ratio = float(cv2.contourArea(contour) / float(mask.size))
    if area_ratio < MIN_PAPER_AREA_RATIO:
        return None, scale, small
    return paper, scale, small


def _edge_samples(mask, side):
    """逐边采样纸面边界点。

    上/下边按**列**扫：对每一列取 mask 的第一个/最后一个非零行。
    左/右边按**行**扫：对每一行取 mask 的第一个/最后一个非零列。
    这正是 research 里验证过的做法——不依赖轮廓角点，避免 approxPolyDP
    在纸边被裁掉时凭空造一个角。

    @returns (samples Nx2 [x,y], clipped_flags bool[N])
    """
    height, width = mask.shape
    ys, xs = np.nonzero(mask)
    if xs.size == 0:
        return np.zeros((0, 2), dtype=np.float64), np.zeros(0, dtype=bool)

    points = []
    clipped = []
    if side == "top":
        # 每列首个非零行：用 np.unique 的 inverse 找最小 y
        order = np.lexsort((ys, xs))
        xs_sorted = xs[order]
        ys_sorted = ys[order]
        first = np.ones(xs_sorted.size, dtype=bool)
        first[1:] = xs_sorted[1:] != xs_sorted[:-1]
        points = np.column_stack([xs_sorted[first], ys_sorted[first]])
        clipped = points[:, 1] <= FRAME_TOLERANCE_PX
    elif side == "bottom":
        order = np.lexsort((ys, xs))
        xs_sorted = xs[order]
        ys_sorted = ys[order]
        last = np.ones(xs_sorted.size, dtype=bool)
        last[:-1] = xs_sorted[1:] != xs_sorted[:-1]
        points = np.column_stack([xs_sorted[last], ys_sorted[last]])
        clipped = points[:, 1] >= (height - 1) - FRAME_TOLERANCE_PX
    elif side == "left":
        order = np.lexsort((xs, ys))
        ys_sorted = ys[order]
        xs_sorted = xs[order]
        first = np.ones(ys_sorted.size, dtype=bool)
        first[1:] = ys_sorted[1:] != ys_sorted[:-1]
        points = np.column_stack([xs_sorted[first], ys_sorted[first]])
        clipped = points[:, 0] <= FRAME_TOLERANCE_PX
    elif side == "right":
        order = np.lexsort((xs, ys))
        ys_sorted = ys[order]
        xs_sorted = xs[order]
        last = np.ones(ys_sorted.size, dtype=bool)
        last[:-1] = ys_sorted[1:] != ys_sorted[:-1]
        points = np.column_stack([xs_sorted[last], ys_sorted[last]])
        clipped = points[:, 0] >= (width - 1) - FRAME_TOLERANCE_PX
    else:
        raise StandardizeError("INVALID_TASK", f"未知的边：{side}")

    return np.asarray(points, dtype=np.float64), np.asarray(clipped, dtype=bool)


def _classify_edge(points, clipped, side):
    """拟合一条边并判定可见性。

    可见性的三个取值（与 operations_json.edges[].visibility 一一对应）：
      · visible   —— 有点、内点率够、且**不是全部贴在画框上**：这是真实纸边；
      · frame     —— 采样点基本都贴着画面边缘：纸边被裁掉了，只能按画框裁剪，
                      **绝不外推**（DESIGN §12.2 / research §可见边约束）；
      · unknown   —— 点太少或拟合不出可信直线：不做任何断言。

    关键规则：「贴画框本身不是报警」（research 原话），报警的是
    「贴画框却被当成纸边做透视推断」。所以 frame 边永远 used_for_warp=False。
    """
    record = {
        "name": side,
        "visibility": "unknown",
        "used_for_warp": False,
        "inlier_count": 0,
        "sample_count": int(points.shape[0]),
        "inlier_ratio": 0.0,
        "rms": None,
        "frame_clamped": False,
    }

    if points.shape[0] < MIN_EDGE_SAMPLES:
        # 采样点太少：可能是纸面只露出一条窄边，也可能是 mask 碎裂。
        # 不要拿几十个点去拟合一条边再外推——那是伪造信息。
        return record, None

    # 大部分采样点贴着画框 → 这条边在画面外。先判这个再拟合：
    # 贴框的点连起来也「能拟合出一条直线」，那条线只是画面边界，不是纸边。
    frame_ratio = float(clipped.mean()) if clipped.size else 0.0
    if frame_ratio >= 0.5:
        record["visibility"] = "frame"
        record["frame_clamped"] = True
        # 仍然给出诊断数值：这是「画框直边」的拟合质量，不是纸边质量
        fitted = _fit_ransac_line(points)
        if fitted is not None:
            _, mask, rms = fitted
            record["inlier_count"] = int(mask.sum())
            record["inlier_ratio"] = round(float(mask.mean()), 4)
            record["rms"] = None if rms == float("inf") else round(float(rms), 4)
        return record, None

    fitted = _fit_ransac_line(points)
    if fitted is None:
        return record, None
    line, mask, rms = fitted
    inlier_count = int(mask.sum())
    inlier_ratio = float(mask.mean())

    record["inlier_count"] = inlier_count
    record["inlier_ratio"] = round(inlier_ratio, 4)
    record["rms"] = None if rms == float("inf") else round(float(rms), 4)

    if inlier_ratio >= MIN_INLIER_RATIO:
        record["visibility"] = "visible"
        record["used_for_warp"] = True
        return record, line

    # 有边界点但撑不起一条直线：可能是弯曲纸边、遮挡、或 mask 被印刷内容侵蚀。
    # 归 unknown（不参与 warp），让质量判据把结果压到 needs_review。
    record["visibility"] = "unknown"
    return record, None


def _detect_quad(image_bgr):
    """完整检测：mask → 四边 → 四角（原图坐标）。

    @returns dict（含 quad 原图坐标、edges 诊断、质量素材）或抛 StandardizeError
    """
    height, width = image_bgr.shape[:2]
    mask, scale, small = _paper_mask(image_bgr)
    if mask is None:
        raise StandardizeError(
            "DETECTION_FAILED",
            "未能在画面中找到纸面候选（Lab 色度分割后没有足够大的连通域）",
        )

    det_height, det_width = mask.shape
    ys, xs = np.nonzero(mask)
    bbox = (float(xs.min()), float(ys.min()), float(xs.max()), float(ys.max()))
    paper_area_ratio = float(np.count_nonzero(mask) / float(mask.size))

    edges = {}
    lines = {}
    for side in ("top", "right", "bottom", "left"):
        points, clipped = _edge_samples(mask, side)
        record, line = _classify_edge(points, clipped, side)
        edges[side] = record
        if line is not None:
            lines[side] = line

    # 四角 = 相邻两边求交。可见边优先用拟合直线；贴框/未知边用 bbox 补线。
    corner_specs = (
        ("TL", "left", "top"),
        ("TR", "right", "top"),
        ("BR", "right", "bottom"),
        ("BL", "left", "bottom"),
    )
    corners = {}
    corner_sources = {}
    for name, vertical, horizontal in corner_specs:
        line_v = lines.get(vertical)
        line_h = lines.get(horizontal)
        point = None
        sources = []
        if line_v is not None and line_h is not None:
            point = _intersect(line_v, line_h)
            sources = [vertical, horizontal]
        if point is None:
            # 至少一条边不可见：用 bbox 的对应边界补一条轴对齐线再求交。
            # 这不是「外推纸边」——bbox 是 mask 真实覆盖范围，贴合可见边的那侧
            # 是真实位置；只有贴框侧才退化成画框。
            fallback_v = vertical if line_v is None else None
            fallback_h = horizontal if line_h is None else None
            if fallback_v is None and fallback_h is None:
                # 两条边都拟合出来了却交不出点 → 平行，说明检测本身矛盾
                raise StandardizeError("DETECT_FAILED", f"相邻两边平行，无法求角：{vertical}/{horizontal}")
            v_line = line_v if line_v is not None else np.array(
                [1.0, 0.0, -float(bbox[0] if vertical == "left" else bbox[2])], dtype=np.float64
            )
            h_line = line_h if line_h is not None else np.array(
                [0.0, 1.0, -float(bbox[1] if horizontal == "top" else bbox[3])], dtype=np.float64
            )
            point = _intersect(v_line, h_line)
            sources = [s for s in (vertical, horizontal) if lines.get(s) is not None]
            for fallback in (fallback_v, fallback_h):
                if fallback is not None:
                    sources.append(f"{fallback}:frame")
        if point is None:
            raise StandardizeError("DETECT_FAILED", f"无法求出角点 {name}")
        corners[name] = point
        corner_sources[name] = sources

    quad_det = _order_quad(np.array([corners["TL"], corners["TR"], corners["BR"], corners["BL"]]))
    # 映射回原图像素（**四角基于原图像素**是硬约束）
    quad = quad_det / scale
    quad[:, 0] = np.clip(quad[:, 0], 0.0, float(width - 1))
    quad[:, 1] = np.clip(quad[:, 1], 0.0, float(height - 1))

    # 质量素材
    visible_edges = sum(1 for e in edges.values() if e["visibility"] == "visible")
    frame_edges = sum(1 for e in edges.values() if e["visibility"] == "frame")
    unknown_edges = sum(1 for e in edges.values() if e["visibility"] == "unknown")

    # 「贴框角」必须按**来源**判定，不能按「坐标离画框近」判定。
    #
    # 这两种情况的含义完全相反：
    #   · 角点由两条真实拟合边求交得到，只不过纸面本来就在照片边缘附近 →
    #     位置是可信的（纸真的到这里），不该报警；
    #   · 角点由画框 bbox 补线求交得到 → 这个角是**画面边界**，不是纸角，
    #     真实纸角在照片外面，位置不可信，必须计入质量扣分。
    # 实测第 1 张：底边可见且拟合良好，但纸底只离画面 19px。若按坐标距离判，
    # 会连同两个可信的底角一起算成贴框角（3 个），把一张好图压成 needs_review。
    frame_corner_count = sum(
        1 for name, sources in corner_sources.items() if any(str(s).endswith(":frame") for s in sources)
    )

    return {
        "quad": quad,
        "edges": edges,
        "corner_sources": corner_sources,
        "detection_scale": scale,
        "detection_size": [int(det_width), int(det_height)],
        "paper_area_ratio": paper_area_ratio,
        "visible_edge_count": int(visible_edges),
        "frame_edge_count": int(frame_edges),
        "unknown_edge_count": int(unknown_edges),
        "frame_corner_count": int(frame_corner_count),
        "bbox": bbox,
    }


# ---------------------------------------------------------------------------
# 方向：印刷文字投影只判 0/90
# ---------------------------------------------------------------------------


def _text_projection_score(gray):
    """用印刷文字的**行投影**衡量「这张图看起来是正立的吗」。

    原理：文字行在水平方向排列时，把图像按行求和（行投影）会出现强烈的
    周期性峰值——行与行之间是空白，行内是墨迹。转了 90° 之后文字行变成
    竖排，行投影的方差会显著下降，而列投影的方差上升。

    因此判据是「行投影方差 / 列投影方差」：
      · 比值 > 1  → 文字行水平 → 0°（或 180°，这两者投影相同，本轮不区分）；
      · 比值 <= 1 → 文字行竖直 → 需要 90°。

    只判 0/90，**不判细角度**（DESIGN §12 只要求「文字方向正向」这一档），
    180° 也**不猜**（research：投影对 180° 不敏感，必须留给人眼——6C）。
    """
    if gray.size == 0:
        return 1.0
    # 先裁掉四周 2%：纸边/背景残留会污染投影（背景是均匀色，方差贡献为 0，
    # 但纸边的硬跳变会产生一个巨大峰值，把真实文字信号压下去）。
    height, width = gray.shape
    top = int(height * 0.02)
    left = int(width * 0.02)
    core = gray[top : height - top, left : width - left]
    if core.size == 0:
        core = gray

    # 二值化必须用**自适应**阈值，不能用全局 Otsu。
    #
    # 这不是偏好问题：9 张真实样本上实测，全局 Otsu 会把「纸张左亮右暗」的
    # 大片渐变整块判成墨迹（暗侧平均亮度接近阈值），墨迹占比冲到 36%，
    # 行列投影的方差被这块低频梯度主导，方向判据全部退化成「竖排」。
    # 自适应均值阈值把局部亮度基准消掉，墨迹占比回到 6–12%（真实水平），
    # 9/9 方向全对。
    #
    # 窗口取「短边的 3%」并强制奇数：约等于 2–3 个字符宽，大到能包住一整行
    # 文字，小到不会跨过纸面的整体明暗变化。
    if height <= 10 or width <= 10:
        return 1.0
    block = max(15, int(min(core.shape[0], core.shape[1]) * 0.03) | 1)
    binary = cv2.adaptiveThreshold(
        core, 255, cv2.ADAPTIVE_THRESH_MEAN_C, cv2.THRESH_BINARY_INV, block, 12
    )
    # 只为消除孤立噪点：这个核必须远小于一个字符，否则文字本身会被抹掉
    binary = cv2.morphologyEx(binary, cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))

    # 归一化成「像素数」而不是 0–255 的和：方差量级与图尺寸无关，阈值可移植
    row_profile = binary.sum(axis=1, dtype=np.float64) / 255.0
    col_profile = binary.sum(axis=0, dtype=np.float64) / 255.0

    # 判据用**投影的一阶差分**的方差，而不是投影本身的方差。
    #
    # 实测差别很大（9 张真实样本、同一批 warp 图）：
    #   · 投影方差：需转的一组 0.22–0.95，不转的只有 3.38，最模糊的一张
    #     高达 0.948 —— 已经贴近 1，判据几乎没有间隔余量；
    #   · 差分方差：需转组 0.19–0.58，不转组 2.51，间隔 4.3 倍。
    # 原因是文字行的「锐利交替」（有字/空白）体现在投影的**跳变**上，
    # 而投影本身的方差还会被纸面整体的明暗渐变拉高，那是与方向无关的低频
    # 成分，正是它把第 8 张推到了 0.948。取差分等于一次高通，把低频抵掉。
    row_edges = np.abs(np.diff(row_profile))
    col_edges = np.abs(np.diff(col_profile))
    row_score = float(np.var(row_edges))
    col_score = float(np.var(col_edges))
    if col_score <= 1e-9:
        return 1.0 if row_score <= 1e-9 else 1000.0
    return row_score / col_score


def _decide_rotation(gray_probable):
    """由文字投影给出 0/90 的旋转决定。

    返回 (quarter_turns, basis, confidence)：
      · quarter_turns=1 表示**逆时针** 90°（OpenCV 的 ROTATE_90_COUNTERCLOCKWISE）；
      · 真实样本里 1–8 张横躺需逆时针 90°、第 9 张不转——但那是**真值，
        不是规则**，绝不能硬编码「前 8 张必转」。这里只根据像素说话。
    confidence 是「方向判断有多确定」，用两个投影比值的差距表达：
    比值接近 1 说明行/列方向没有明显差别（例如整页都是图形题），
    此时 confidence 低，交给质量判据压 needs_review 也可以接受。
    """
    ratio = _text_projection_score(gray_probable)
    if ratio >= 1.0:
        quarter_turns = 0
        basis = "text-row-projection-horizontal"
    else:
        quarter_turns = 1
        basis = "text-row-projection-vertical"

    # confidence = 「比值离 1 有多远」，用对数距离而不是线性差值。
    #
    # 为什么用对数：比值 0.5 与 2.0 是**同样确定**的相反判断（都是两倍），
    # 线性差值会给它们 0.5 与 1.5，一个判成「不确定」一个判成「非常确定」。
    #
    # 实测 9 张真实样本（差分方差比值）：需转组 0.19–0.58、不转组 2.51，
    # 最近的 log 距离也有 0.55，所以 saturating 到 0.99 会让 confidence 失去
    # 区分能力 —— 那样 ORIENTATION_UNCERTAIN 这条判据就永远不触发，
    # 「方向看不出来时拦下来」这个要求等于没实现。
    # 因此用「2 倍比值 = 0.75，8 倍 = 0.99」这个刻度，让 0.55 的门槛落在
    # 约 1.05 倍（几乎完全无差别）与 2 倍之间，保留真实的判据意义。
    log_distance = abs(float(np.log(max(ratio, 1e-9))))
    confidence = min(0.99, 0.5 + log_distance / 1.5)
    return quarter_turns, basis, round(float(confidence), 4)


# ---------------------------------------------------------------------------
# 几何：quad 边长 → 输出尺寸 → homography → warp
# ---------------------------------------------------------------------------


def _quad_dimensions(quad):
    """由 quad 的边长算输出宽高（**禁止固定纸张比例**，DESIGN §12.1）。

    w = max(|TR-TL|, |BR-BL|)
    h = max(|BL-TL|, |BR-TR|)

    取两对边的最大值而不是平均值：少裁一点（宁可多留 1–2% 边缘）比切掉
    题号或页眉安全——DESIGN §12.2 的验收是「完整包含卷面印刷内容」。
    """
    tl, tr, br, bl = quad
    width = max(np.linalg.norm(tr - tl), np.linalg.norm(br - bl))
    height = max(np.linalg.norm(bl - tl), np.linalg.norm(br - tr))
    if width < 2.0 or height < 2.0:
        raise StandardizeError("DETECTION_FAILED", "检测到的四边形过小，无法标准化")
    return float(width), float(height)


def _rotation_matrix(size, quarter_turns):
    """把「warp 后的矩形（宽 w、高 h）」再旋转 quarter_turns 个 90° 的仿射矩阵。

    为什么必须显式给矩阵而不是用 cv2.rotate 完事：最终 homography 必须
    **包含**旋转（planner 明确点名的最易错点）。warp 之后单独 rotate 再存
    第一步的矩阵，重做时就会得到方向不同的图。

    OpenCV 的 ROTATE_90_COUNTERCLOCKWISE（逆时针 90°）把原图 (w,h) 映射成 (h,w)：
        (x, y) → (y, w-1-x)
    """
    w, h = size
    if quarter_turns == 0:
        return np.eye(3, dtype=np.float64)
    if quarter_turns == 1:
        # 逆时针：new_x = y, new_y = w-1-x
        return np.array([[0.0, 1.0, 0.0], [-1.0, 0.0, float(w - 1)], [0.0, 0.0, 1.0]], dtype=np.float64)
    if quarter_turns == 2:
        return np.array([[-1.0, 0.0, float(w - 1)], [0.0, -1.0, float(h - 1)], [0.0, 0.0, 1.0]], dtype=np.float64)
    if quarter_turns == 3:
        # 顺时针 90°：new_x = h-1-y, new_y = x
        return np.array([[0.0, -1.0, float(h - 1)], [1.0, 0.0, 0.0], [0.0, 0.0, 1.0]], dtype=np.float64)
    raise StandardizeError("INVALID_TASK", f"quarter_turns 必须是 0–3，收到 {quarter_turns}")


def _quality(detection, quad, rotation_confidence, output_width, output_height, upscaled):
    """质量判据 → (decision, score, reason_codes, warnings)。

    判据来源是 DESIGN §12.2 的四条 + research §产品门槛建议。所有阈值只做
    「是否需要人看一眼」的分档，**不声称准确率**。
    """
    # 两类信号的区分是本函数的核心（DESIGN §12.2 第 1/2 条）：
    #   · reason_codes = **已知的**「这张图可能不对」——必须人看一眼；
    #   · warnings     = 「有点弱但可接受」——只记录，不拦。
    #
    # 反例（必须避免）：把「贴画框」一律当报警。research 已明确这批照片里
    # 纸张几乎占满画面、36 条候选边里 31 条贴着画框，那是**常态**；
    # 真正该报警的是「贴画框却被当成纸边做了透视推断」，而本实现对此的
    # 处理是 used_for_warp=False + bbox 补线，也就是说贴框本身已被正确降级。
    reason_codes = []
    warnings = []

    visible = detection["visible_edge_count"]
    unknown = detection["unknown_edge_count"]
    paper_ratio = detection["paper_area_ratio"]
    frame_corners = detection["frame_corner_count"]

    score = 1.0

    # 1. 可见边：0 条意味着四角完全由 bbox 决定，输出形状基本是画框裁切
    if visible == 0:
        score -= 0.45
        reason_codes.append("NO_VISIBLE_EDGE")
    elif visible <= 2:
        score -= 0.15
        warnings.append(f"只有 {visible} 条可见纸边")

    # 2. 未知边（有采样点却拟合不出可信直线）是明确的坏信号：
    #    它没有参与 warp，但说明那个方向的信息不可用，四角靠 bbox 兜底
    if unknown > 0:
        score -= 0.1 * unknown
        reason_codes.append("EDGE_UNKNOWN")

    # 3. 纸面占画面比例过低：可能是误检到书/桌面反光/纸张只占一角
    if paper_ratio < 0.25:
        score -= 0.25
        reason_codes.append("PAPER_AREA_TOO_SMALL")
    elif paper_ratio < 0.5:
        score -= 0.05
        warnings.append(f"纸面只占画面 {paper_ratio:.0%}")

    # 4. 三个及以上角点由画框补线得到 → 输出形状几乎是「画框矩形」，
    #    真实纸角可能都在照片外，四角位置不可信。一到两个是可接受的常态。
    if frame_corners >= 3:
        score -= 0.2
        reason_codes.append("CORNERS_AT_FRAME")
    elif frame_corners >= 1:
        warnings.append(f"{frame_corners} 个角点由画框补线得到")

    # 5. 方向判断不确定：行/列投影比值接近 1，两个方向看起来一样。
    #    必须拦：错误旋转的标准化图比「显示原件」更糟（DESIGN §12.2 第 2 条）。
    #    confidence 已按对数距离定义，0.55 对应比值在同一方向的约 1.05 倍以内。
    if rotation_confidence < 0.55:
        score -= 0.15
        reason_codes.append("ORIENTATION_UNCERTAIN")

    # 6. 输出比例异常：**不做 A4 假设**（DESIGN §12.1），只报「物理上不可能是
    #    一张正常练习页」的极端细长。0.2–5.0 之外几乎必然是检测把桌面/地板
    #    并进来了，或者四角顺序错了。
    aspect = output_width / float(output_height) if output_height else 0.0
    if aspect <= 0 or aspect < 0.2 or aspect > 5.0:
        score -= 0.3
        reason_codes.append("ASPECT_ANOMALY")

    # 7. 四边形退化（宽或高不到 2px）→ 几何上已经不可信
    quad_width = quad[:, 0].max() - quad[:, 0].min()
    quad_height = quad[:, 1].max() - quad[:, 1].min()
    if quad_width < 2 or quad_height < 2:
        score -= 0.4
        reason_codes.append("QUAD_DEGENERATE")

    score = max(0.0, min(1.0, score))
    # 双重条件：score 表达「扣了多少分」，reason_codes 表达「是否存在已知问题」。
    # 两者任一不满足就进待复核——宁可让人确认一次，也不要静默交出一张
    # 可能切掉题号或方向反了的图。
    decision = "ready" if score >= 0.6 and not reason_codes else "needs_review"
    return decision, round(float(score), 4), reason_codes, warnings


# ---------------------------------------------------------------------------
# 输出
# ---------------------------------------------------------------------------


def _read_image(source_path):
    """只读解码 + 手工应用 EXIF 方向（方向**只应用一次**）。

    用 cv2.imdecode 而不是 cv2.imread：
      · imread 在某些 OpenCV 构建上对非 ASCII 文件名会失败（本项目的路径
        含中文科目/学期目录名）；
      · imdecode 让我们控制字节读取，也便于未来换支持 HEIC 的解码器。

    方向处理的环境事实（本机实测，cv2 5.1.0）：
      `cv2.imdecode(raw, cv2.IMREAD_COLOR)` **已经会**按 EXIF orientation
      旋转像素（orientation=6 的 100×50 JPEG 解出来是 100×50 的竖幅，
      即已转置）。旧注释写的「OpenCV 4.x 默认不应用 EXIF」是错的，
      按那个假设再手工转一次就会**双重旋转**：orientation=6/8 输出方向错
      180°，镜像方向错得更离谱，且 operations_json 的 input.quad /
      source.origW/origH 会落在双重旋转后的坐标空间，与声明的
      coordinate_space 矛盾。

    所以这里二选一：解码时显式加 `IMREAD_IGNORE_ORIENTATION` 让 cv2
    **不**应用方向，再由下面的 PIL 读 orientation 并手工应用一次。
    这样 `coordinate_space = exif-applied-original-pixels` 的契约不变
    （quad / 矩阵 / 6B 四角 / 6C 人工四角的坐标语义都不用改）。
    """
    if not os.path.isfile(source_path):
        raise StandardizeError("SOURCE_NOT_FOUND", "原件不存在或不可读")
    with open(source_path, "rb") as handle:
        raw = np.frombuffer(handle.read(), dtype=np.uint8)
    if raw.size == 0:
        raise StandardizeError("SOURCE_UNREADABLE", "原件为空")
    # 该常量自 OpenCV 3.4.3 起存在；缺失说明构建异常，此时无法保证「只应用
    # 一次」——宁可明确失败，也不要交出一张可能双重旋转的标准化图。
    ignore_orientation = getattr(cv2, "IMREAD_IGNORE_ORIENTATION", None)
    if ignore_orientation is None:
        raise StandardizeError(
            "SOURCE_UNREADABLE",
            "当前 OpenCV 构建缺少 IMREAD_IGNORE_ORIENTATION，无法保证 EXIF 方向只应用一次",
        )
    image = cv2.imdecode(raw, cv2.IMREAD_COLOR | int(ignore_orientation))
    if image is None:
        raise StandardizeError("SOURCE_UNREADABLE", "无法解码原件（不是受支持的图片）")
    # 加了 IGNORE_ORIENTATION 之后，**必须**由这里应用方向；PIL 是唯一的方向
    # 来源，缺了它就无法履行 coordinate_space 的契约。宁可明确失败，也不要
    # 交出一张方向错误（或方向未知却声称已应用）的标准化图。
    try:
        from PIL import Image as PILImage
    except Exception:
        raise StandardizeError(
            "SOURCE_UNREADABLE",
            "缺少 Pillow（PIL），无法读取 EXIF 方向；请按 AGENTS §4.1a 使用项目 venv",
        )
    jpeg_orientation = 1
    try:
        with PILImage.open(source_path) as probe:
            exif = probe.getexif()
            jpeg_orientation = int(exif.get(0x0112, 1) or 1)
    except Exception:
        # EXIF 读不出（非 JPEG / 标签损坏）：按 orientation=1 处理。
        # 这与「没有 EXIF 方向」等价，是唯一不需要猜的分支。
        jpeg_orientation = 1
    image = _apply_exif_orientation(image, jpeg_orientation)
    return image, jpeg_orientation


def _apply_exif_orientation(image, orientation):
    """把 EXIF orientation 应用到像素上，使后续所有坐标都在「显示方向」空间。

    1–8 的定义见 EXIF 2.32 §4.6.4。方向按「先水平镜像再旋转」的等价写法
    实现，并与 `PIL.ImageOps.exif_transpose` 逐像素对齐（orientation 5/7
    是镜像 + 旋转的组合，两者**顺序敏感**：先翻转后旋转必须用**相反**的
    旋转方向，写反了会得到「镜像后再转 180°」的错误结果 —— 这个 bug 已在
    补的测试里用逐像素比对钉住）。
    """
    if orientation == 1:
        return image
    if orientation == 2:
        # 水平镜像（左右翻）
        return cv2.flip(image, 1)
    if orientation == 3:
        return cv2.rotate(image, cv2.ROTATE_180)
    if orientation == 4:
        # 垂直镜像（上下翻）
        return cv2.flip(image, 0)
    if orientation == 5:
        # 显示时：转置（沿主对角线翻转）= 先左右镜像，再逆时针 90°
        return cv2.rotate(cv2.flip(image, 1), cv2.ROTATE_90_COUNTERCLOCKWISE)
    if orientation == 6:
        # 显示时：顺时针 90°（手机竖拍最常见）
        return cv2.rotate(image, cv2.ROTATE_90_CLOCKWISE)
    if orientation == 7:
        # 显示时：反转置（沿副对角线翻转）= 先左右镜像，再顺时针 90°
        return cv2.rotate(cv2.flip(image, 1), cv2.ROTATE_90_CLOCKWISE)
    if orientation == 8:
        # 显示时：逆时针 90°
        return cv2.rotate(image, cv2.ROTATE_90_COUNTERCLOCKWISE)
    return image


def _write_jpeg(image_bgr, target_path, quality):
    """写 JPEG（4:4:4，不做色度抽样）。

    为什么强制 4:4:4：默认的 4:2:0 会把色度分辨率砍一半，淡铅笔字与彩色
    批改笔迹的边缘会糊成灰块——DESIGN §12.2 的验收标准正是「人能清楚阅读
    pencil marks 和 teacher corrections」。

    注意 sampling factor 必须传**枚举值**（0x44=68 这类「按位拼出来的数」
    OpenCV 不认，实测会静默回退成 4:2:0——那等于这条约束完全没生效）。
    枚举存在性已在 5.x 上核实（IMWRITE_JPEG_SAMPLING_FACTOR_444 = 1118481）。

    输出写临时文件再由 Node 发布：本函数只写 work_dir 里的路径。
    """
    sampling = getattr(cv2, "IMWRITE_JPEG_SAMPLING_FACTOR_444", None)
    params = [int(cv2.IMWRITE_JPEG_QUALITY), int(quality)]
    if sampling is not None:
        params += [int(cv2.IMWRITE_JPEG_SAMPLING_FACTOR), int(sampling)]
    ok, buffer = cv2.imencode(".jpg", image_bgr, params)
    if not ok:
        raise StandardizeError("OUTPUT_WRITE_FAILED", "JPEG 编码失败")
    directory = os.path.dirname(target_path)
    if directory:
        os.makedirs(directory, exist_ok=True)
    with open(target_path, "wb") as handle:
        handle.write(buffer.tobytes())
    return int(buffer.size)


def _describe_output(path, image_bgr):
    height, width = image_bgr.shape[:2]
    return {
        "path": path,
        "width": int(width),
        "height": int(height),
        "byte_size": int(os.path.getsize(path)),
        "media_type": "image/jpeg",
    }


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------


def _normalize_quad(quad):
    """四角按 TL, TR, BR, BL 输出为 [[x, y], ...]（原图像素，浮点）。"""
    ordered = _order_quad(quad)
    return [[round(float(p[0]), 3), round(float(p[1]), 3)] for p in ordered]


def process(payload):
    """执行一次标准化，返回完整结果 dict。"""
    source_path = payload.get("source_path")
    work_dir = payload.get("work_dir")
    if not isinstance(source_path, str) or source_path == "":
        raise StandardizeError("INVALID_TASK", "缺少参数：source_path")
    if not isinstance(work_dir, str) or work_dir == "":
        raise StandardizeError("INVALID_TASK", "缺少参数：work_dir")
    if not os.path.isabs(source_path) or not os.path.isabs(work_dir):
        raise StandardizeError("INVALID_TASK", "source_path / work_dir 必须是绝对路径")

    standardized_max_edge = int(_require_number(payload, "standardized_max_edge", 2560, 1))
    thumbnail_max_edge = int(_require_number(payload, "thumbnail_max_edge", 640, 1))
    jpeg_quality = int(_require_number(payload, "jpeg_quality", 92, 1))
    algorithm = payload.get("algorithm", ALGORITHM)
    if algorithm != ALGORITHM:
        # 算法版本与数据契约绑定（schema_version + algorithm 一起决定 operations
        # 的合法形状）。不认识的一律拒绝，而不是按新版本写旧形状。
        raise StandardizeError("INVALID_TASK", f"不支持的算法版本：{algorithm}")

    image, exif_orientation = _read_image(source_path)
    source_height, source_width = image.shape[:2]

    detection = _detect_quad(image)
    quad = detection["quad"]
    quad_width, quad_height = _quad_dimensions(quad)

    # =====================================================================
    # 几何：**先按四边形真实尺寸摆正，再判方向，最后统一缩放**
    #
    # 为什么不能「先缩再转」或「先转再缩」拍脑袋定一个尺寸：
    #   长边约束作用在**最终输出**上，而最终输出的长边是转完才知道的
    #   （竖版 1800×2500 转 90° 变 2500×1800，长边仍是 2500，但要转的
    #   那一版在转之前长边是 2500 —— 两者相同；真正会算错的是「先按
    #   转前长边缩放、再旋转」，旋转不会改变长边，所以其实安全）。
    #   真正的坑是**不放大**：若四边形本身小于 2560，先缩到 2560 就是放大，
    #   那是 DESIGG §12 明确禁止的。所以第一段 warp 用**原始四边形尺寸**，
    #   最后一段才按长边约束缩，且只缩不放。
    # =====================================================================
    quad_out_w = max(1, int(round(quad_width)))
    quad_out_h = max(1, int(round(quad_height)))
    source_quad = np.array(
        [[0, 0], [quad_out_w - 1, 0], [quad_out_w - 1, quad_out_h - 1], [0, quad_out_h - 1]],
        dtype=np.float64,
    )
    base_matrix = _homography_from_quad(quad, source_quad)
    warped = cv2.warpPerspective(
        image,
        base_matrix,
        (quad_out_w, quad_out_h),
        flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_REPLICATE,
    )

    # ---- 方向：0/90，基于 warp 后（已按 quad 摆正）的灰度图 ----
    gray_for_orientation = cv2.cvtColor(warped, cv2.COLOR_BGR2GRAY)
    quarter_turns, rotation_basis, rotation_confidence = _decide_rotation(gray_for_orientation)

    if quarter_turns != 0:
        rotation = _rotation_matrix((quad_out_w, quad_out_h), quarter_turns)
        rotated_w, rotated_h = _rotated_size(quad_out_w, quad_out_h, quarter_turns)
        warped = cv2.warpPerspective(
            warped, rotation, (rotated_w, rotated_h), flags=cv2.INTER_CUBIC
        )
        # 最终矩阵必须**包含**旋转：它作用在**原图**坐标上直接得到最终图。
        # 只存第一步的 base_matrix 会让「重做」少转 90°（planner 点名的易错点）。
        final_matrix = rotation @ base_matrix
        final_width, final_height = int(rotated_w), int(rotated_h)
    else:
        rotation = np.eye(3, dtype=np.float64)
        final_matrix = base_matrix
        final_width, final_height = int(quad_out_w), int(quad_out_h)

    # ---- 长边约束（只缩不放）----
    final_long = max(final_width, final_height)
    if final_long > standardized_max_edge:
        resize_scale = standardized_max_edge / float(final_long)
    else:
        resize_scale = 1.0
    # upscaled 严格由「实际有没有放大」决定，而不是写死 False：
    # 上面的分支已保证 resize_scale <= 1，所以这里恒为 False；但写成表达式
    # 而不是字面量，将来若有人改动缩放逻辑，数据契约字段会如实跟着变。
    upscaled = resize_scale > 1.0
    final_w = max(1, int(round(final_width * resize_scale)))
    final_h = max(1, int(round(final_height * resize_scale)))
    if (final_w, final_h) != (final_width, final_height):
        warped = cv2.resize(warped, (final_w, final_h), interpolation=cv2.INTER_AREA)
        scale_matrix = np.array(
            [[resize_scale, 0.0, 0.0], [0.0, resize_scale, 0.0], [0.0, 0.0, 1.0]], dtype=np.float64
        )
        final_matrix = scale_matrix @ final_matrix

    # ---- 缩略图：从标准化图再缩（不是从原图重算）----
    thumb_long = max(final_w, final_h)
    if thumb_long > thumbnail_max_edge:
        thumb_scale = thumbnail_max_edge / float(thumb_long)
        thumb_w = max(1, int(round(final_w * thumb_scale)))
        thumb_h = max(1, int(round(final_h * thumb_scale)))
        thumbnail_image = cv2.resize(warped, (thumb_w, thumb_h), interpolation=cv2.INTER_AREA)
    else:
        thumbnail_image = warped

    # ---- 写文件（临时目录）----
    standardized_path = os.path.join(work_dir, "standardized.jpg")
    thumbnail_path = os.path.join(work_dir, "thumbnail.jpg")
    _write_jpeg(warped, standardized_path, jpeg_quality)
    _write_jpeg(thumbnail_image, thumbnail_path, jpeg_quality)

    # ---- 质量 ----
    decision, score, reason_codes, warnings = _quality(
        detection, quad, rotation_confidence, final_w, final_h, upscaled
    )

    edges = []
    for side in ("top", "right", "bottom", "left"):
        record = detection["edges"][side]
        edges.append(
            {
                "name": record["name"],
                "visibility": record["visibility"],
                "used_for_warp": bool(record["used_for_warp"]),
                "inlier_count": int(record["inlier_count"]),
                "sample_count": int(record["sample_count"]),
                "inlier_ratio": float(record["inlier_ratio"]),
                "rms": record["rms"],
                "frame_clamped": bool(record["frame_clamped"]),
            }
        )

    matrix_list = [[round(float(value), 10) for value in row] for row in final_matrix]
    # 行列式必须非零：Node 侧也会验，这里先自查，避免把坏矩阵当成功交出去
    if abs(float(np.linalg.det(final_matrix))) < 1e-12:
        raise StandardizeError("HOMOGRAPHY_INVALID", "单应矩阵退化（行列式为 0）")

    operations = {
        "schema_version": 1,
        "algorithm": ALGORITHM,
        "source": {
            "capture_id": payload.get("capture_id"),
            "origW": int(source_width),
            "origH": int(source_height),
            # 坐标空间必须写死：EXIF 方向已应用到像素上，所以四角都在
            # 「显示方向」空间。重做时若 EXIF 变了会得到同一空间的不同原图，
            # 但原件不可变，因此这个值在一条 Capture 上恒定。
            "coordinate_space": "exif-applied-original-pixels",
            "exif_orientation": int(exif_orientation),
        },
        "input": {
            "mode": "auto",
            "quad": _normalize_quad(quad),
        },
        "edges": edges,
        "homography": {
            "matrix": matrix_list,
            "destination_width": int(final_w),
            "destination_height": int(final_h),
        },
        "rotation": {
            "quarter_turns": int(quarter_turns),
            "basis": rotation_basis,
            "confidence": float(rotation_confidence),
        },
        "output": {
            "width": int(final_w),
            "height": int(final_h),
            # 「一个原图像素在最终输出里占多少像素」的总比例（含四边形
            # 摆正 + 旋转 + 长边约束）。重做时用它核对尺寸，不要用 quad 边长。
            "scale": round(float(resize_scale), 10),
            "max_edge": int(standardized_max_edge),
            "aspect_ratio": round(float(final_w) / float(final_h), 6),
            "upscaled": bool(upscaled),
            "enhancement": "none",
        },
        "diagnostics": {
            "detection_scale": round(float(detection["detection_scale"]), 10),
            "detection_size": detection["detection_size"],
            "quad_width": round(float(quad_width), 4),
            "quad_height": round(float(quad_height), 4),
            "corner_sources": detection["corner_sources"],
        },
        "quality": {
            "decision": decision,
            "score": float(score),
            "reason_codes": reason_codes,
            "warnings": warnings,
            "visible_edge_count": int(detection["visible_edge_count"]),
            "frame_edge_count": int(detection["frame_edge_count"]),
            "paper_area_ratio": round(float(detection["paper_area_ratio"]), 6),
        },
        "review": {
            "needs_review": decision != "ready",
            "reviewed_by": None,
            "reviewed_at": None,
        },
        "created_with": {
            "python": sys.version.split()[0],
            "opencv": cv2.__version__,
            "algorithm_version": ALGORITHM,
        },
    }

    return {
        "ok": True,
        "operations": operations,
        "outputs": {
            "standardized": _describe_output(standardized_path, warped),
            "thumbnail": _describe_output(thumbnail_path, thumbnail_image),
        },
    }


def _homography_from_quad(src_quad, dst_quad):
    """四点对应求 3×3 单应矩阵（直接线性变换 DLT，h33 归一化为 1）。

    为什么不用 cv2.getPerspectiveTransform：
      · OpenCV 5 把入参断言收紧成必须是 CV_32F，用 float64 会直接抛
        `src.checkVector(2, CV_32F) == 4`；降成 float32 又会把 4096px 级
        坐标的有效位数压到 7 位十进制（虽然够用，但没必要）；
      · 矩阵要落库长期保存，用 float64 解出来的系数在重放时误差更小。
    这里用 8×8 线性方程组显式求解，版本无关且结果可复现。
    """
    src = np.asarray(src_quad, dtype=np.float64).reshape(4, 2)
    dst = np.asarray(dst_quad, dtype=np.float64).reshape(4, 2)
    rows = []
    for (x, y), (u, v) in zip(src, dst):
        # 齐次形式：h11x+h12y+h13 - u(h31x+h32y+h33) = 0
        # 9 个未知量 (h11..h32, h33)，最后一列必须是 **-u / -v**：
        # 写成 +u 等价于解 u = (...)/ (...)，符号全反，实测会把
        # TR 映射到负坐标（矩阵行列式符号错），warp 出来是一张黑图。
        rows.append([x, y, 1.0, 0.0, 0.0, 0.0, -u * x, -u * y, -u])
        rows.append([0.0, 0.0, 0.0, x, y, 1.0, -v * x, -v * y, -v])
    matrix = np.asarray(rows, dtype=np.float64)
    # 最小二乘：4 组对应给 8 个方程，齐次系统用 SVD 取最小奇异向量。
    # 解向量就是 9 个未知量 (h11..h33)，直接 reshape 成 3×3。
    _, _, vh = np.linalg.svd(matrix)
    homography = vh[-1].reshape(3, 3)
    if abs(homography[2, 2]) > 1e-12:
        homography = homography / homography[2, 2]
    return homography.astype(np.float64)


def _rotated_size(width, height, quarter_turns):
    if quarter_turns in (1, 3):
        return (int(height), int(width))
    return (int(width), int(height))


def main(argv):
    if len(argv) >= 2:
        try:
            with open(argv[1], "r", encoding="utf-8") as handle:
                payload = json.load(handle)
        except Exception as error:
            print(json.dumps({"ok": False, "error": {"code": "INVALID_TASK", "message": f"无法读取任务 JSON：{error}"}}, ensure_ascii=False))
            return 2
    else:
        try:
            payload = json.load(sys.stdin)
        except Exception as error:
            print(json.dumps({"ok": False, "error": {"code": "INVALID_TASK", "message": f"无法解析 stdin 的任务 JSON：{error}"}}, ensure_ascii=False))
            return 2

    if not isinstance(payload, dict):
        print(json.dumps({"ok": False, "error": {"code": "INVALID_TASK", "message": "任务 JSON 必须是对象"}}, ensure_ascii=False))
        return 2

    try:
        result = process(payload)
    except StandardizeError as error:
        # 错误只写 stderr：stdout 只有一个结果 JSON（成功或失败），Node 以退出码为准
        print(f"[{error.code}] {error.message}", file=sys.stderr)
        print(json.dumps({"ok": False, "error": {"code": error.code, "message": error.message}}, ensure_ascii=False))
        return 1
    except Exception as error:  # noqa: BLE001 - 兜底：任何未预期异常都要有结构化输出
        print(traceback.format_exc(), file=sys.stderr)
        print(json.dumps({"ok": False, "error": {"code": "PROCESS_FAILED", "message": f"{type(error).__name__}: {error}"}}, ensure_ascii=False))
        return 1

    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
