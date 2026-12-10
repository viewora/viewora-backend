"""LaMa (big-lama, Apache 2.0) on the CPU, as a plain function for retouch.erase.

The weights are a TorchScript file baked into the Docker image by warmup.py,
so the service never downloads anything at run time.
"""
from __future__ import annotations

import os
import threading

import numpy as np

MODEL_PATH = os.environ.get("LAMA_MODEL_PATH", "/models/big-lama.pt")


class Lama:
    def __init__(self, path: str = MODEL_PATH):
        import torch  # imported here so retouch.py and the tests never need torch
        self._torch = torch
        torch.set_num_threads(max(1, int(os.environ.get("TORCH_THREADS", os.cpu_count() or 2))))
        self.model = torch.jit.load(path, map_location="cpu").eval()
        self._lock = threading.Lock()   # one fill at a time: it already uses every core

    def __call__(self, img: np.ndarray, mask: np.ndarray) -> np.ndarray:
        torch = self._torch
        h, w = mask.shape
        ph, pw = (-h) % 8, (-w) % 8   # LaMa needs sides divisible by 8
        img_p = np.pad(img, ((0, ph), (0, pw), (0, 0)), mode="symmetric")
        mask_p = np.pad(mask, ((0, ph), (0, pw)), mode="symmetric")
        x = torch.from_numpy(np.ascontiguousarray(img_p.transpose(2, 0, 1)))[None].float()
        m = torch.from_numpy(np.ascontiguousarray((mask_p > 0.5).astype(np.float32)))[None, None]
        with self._lock, torch.inference_mode():
            out = self.model(x, m)
        return out[0].permute(1, 2, 0).numpy()[:h, :w].astype(np.float32)
