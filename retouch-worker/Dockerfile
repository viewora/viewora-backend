# Retouch worker: erases brushed areas of tour photos with LaMa on the CPU, then sleeps.
# Railway service with App Sleeping on (see railway.json, README.md).
FROM python:3.11-slim

ENV PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    PIP_DEFAULT_TIMEOUT=120 \
    PIP_RETRIES=10 \
    LAMA_MODEL_PATH=/models/big-lama.pt

WORKDIR /app
# CPU-only PyTorch (the default wheel bundles ~2 GB of CUDA a CPU server never uses).
RUN pip install --index-url https://download.pytorch.org/whl/cpu torch==2.6.0
COPY requirements.txt .
RUN pip install -r requirements.txt

# Bake the weights into the image, checked against a known hash.
COPY warmup.py model.py ./
RUN python warmup.py

COPY *.py start.sh ./
COPY tests ./tests
CMD ["sh", "start.sh"]
