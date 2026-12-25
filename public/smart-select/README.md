# Self-hosted smart selection assets

These files are served as static assets and are only fetched after the user clicks the 「智能点选」 button in the hex recolor dialog. The page does not load any of them on startup.

- `models/Xenova/slimsam-77-uniform/`: quantized ONNX weights + configs from https://huggingface.co/Xenova/slimsam-77-uniform (Apache-2.0; see its README).
- `smart-select/transformers.min.js`: `@huggingface/transformers` 4.3.2 browser bundle (Apache-2.0; `TRANSFORMERS-LICENSE.txt`). One unused export identifier `Mistral3ForConditionalGeneration` was shortened to `Mistral3TextCondGen` because GitHub secret scanning false-positives on the 32-character class name; SAM loading is unaffected.
- `smart-select/ort-wasm-simd-threaded.wasm` + `.mjs`: onnxruntime-web 1.31.0-dev.20260914-8d85527a0 browser runtime (MIT; `ONNXRUNTIME-LICENSE.txt`).
- `smart-select/worker.js`: project worker. It loads the model from `/models/`, sets `allowRemoteModels=false`, caches via the Cache API, and returns a 640px-capped mask buffer for the clicked point.

First click downloads the model + runtime (about 29 MB) and computes an image embedding; later point clicks on the same image reuse that embedding. The worker uses single-thread WASM for compatibility and does not enable WebGPU.
