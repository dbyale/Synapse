// ── Profile Settings Tooltips ──

export const PROFILE_NAME_TOOLTIP = 'A friendly name to identify this profile.';

export const PROFILE_ICON_TOOLTIP = [
  'A Lucide icon that identifies this profile everywhere it appears: the Profiles page, the profile picker, the chat header, and the assistant label on its replies.',
  'It also replaces the placeholder shown in an empty chat.',
];

export const MODEL_TOOLTIP =
  'The local GGUF model file this profile will use. Select a model that best fits your hardware and quality needs.';

export const PROJECTOR_TOOLTIP =
  'Optional multimodal projector for vision-language models (e.g., LLaVA). Required only when using a model that includes vision capabilities.';

export const MMPROJ_OFFLOAD_TOOLTIP = [
  'Controls whether the multimodal projector is offloaded to the GPU.',
  'When disabled (default), the projector is kept in CPU memory.',
  'Enable to load projector weights into VRAM for faster vision processing.',
];

export const IMAGE_MIN_TOKENS_TOOLTIP = [
  'Minimum number of tokens each image can take.',
  'Only used by vision models with dynamic resolution.',
  'Default: read from model.',
];

export const IMAGE_MAX_TOKENS_TOOLTIP = [
  'Maximum number of tokens each image can take.',
  'Only used by vision models with dynamic resolution.',
  'Default: read from model.',
];

export const MTMD_BATCH_MAX_TOKENS_TOOLTIP = [
  'Maximum number of image tokens per batch when encoding images.',
  'Default: 1024.',
];

// ── Advanced Generation Parameters ──

export const TEMPERATURE_TOOLTIP = [
  "Controls the randomness of the model's output.",
  'Lower values (e.g., 0.1) make output more deterministic and focused.',
  'Higher values (e.g., 1.5) increase creativity and variety.',
  'Range: 0–2. Default: 0.8.',
];

export const TOP_K_TOOLTIP = [
  'Limits token sampling to the K most likely candidates.',
  'A value of 40 means only the top 40 tokens are considered at each step.',
  'Set to 0 to disable and rely on Top P instead.',
  'Default: 40.',
];

export const TOP_P_TOOLTIP = [
  'Nucleus sampling — considers only tokens whose cumulative probability reaches P.',
  'A value of 0.9 means the model considers enough tokens to cover 90% of probability mass.',
  'Range: 0–1. Default: 0.95.',
];

export const MIN_P_TOOLTIP = [
  'Tokens with a probability below this threshold relative to the most likely token are excluded.',
  'Helps filter out very unlikely tokens while keeping the pool dynamic.',
  'Range: 0–1. Default: 0.05.',
];

export const SEED_TOOLTIP = [
  'Random seed for reproducible generation.',
  'Using the same seed, model, and parameters produces identical output.',
  'Set to -1 for fully random output each time.',
  'Default: -1 (random).',
];

// ── Advanced Samplers ──

export const IGNORE_EOS_TOOLTIP = [
  'Ignore the end-of-stream (EOS) token and continue generating.',
  'The model keeps producing tokens past its natural stopping point until another stop condition is reached.',
  'Implies logit bias of -infinity on the EOS token.',
];

export const TYPICAL_P_TOOLTIP = [
  'Locally typical sampling — keeps tokens whose probability is close to the expected entropy of the distribution.',
  'A value of 1.0 disables this sampler.',
  'Range: 0–1. Default: 1.00 (disabled).',
];

export const TOP_N_SIGMA_TOOLTIP = [
  'Top-n-sigma sampling — keeps tokens within n standard deviations of the mean logit.',
  'A value of -1.0 disables this sampler.',
  'Default: -1.00 (disabled).',
];

export const XTC_PROBABILITY_TOOLTIP = [
  'XTC probability — chance of applying XTC (exclude top choice) sampling at each step.',
  'A value of 0.0 disables this sampler.',
  'Range: 0–1. Default: 0.00 (disabled).',
];

export const XTC_THRESHOLD_TOOLTIP = [
  'XTC threshold — excludes top choices whose probability exceeds this threshold.',
  'A value of 1.0 effectively disables XTC.',
  'Range: 0–1. Default: 0.10.',
];

// ── Repeat Penalty ──

export const REPEAT_PENALTY_TOOLTIP = [
  'Discourages the model from repeating recent tokens.',
  'When enabled, the model receives a penalty for tokens that have already appeared in the recent context.',
];

export const LAST_TOKENS_TOOLTIP = [
  'Number of recent tokens scanned for repetition.',
  'A larger range catches longer repetitive patterns.',
  'Default: 64 tokens.',
];

export const REPEAT_PENALTY_VALUE_TOOLTIP = [
  'Strength of the repetition penalty applied to tokens that have already appeared.',
  '1.0 means no penalty. Values above 1.0 increasingly discourage repetition.',
  'Default: 1.00 (no penalty).',
];

export const FREQUENCY_PENALTY_TOOLTIP = [
  'Penalizes tokens proportionally to how often they appear in the recent context.',
  'Frequently repeated tokens receive a stronger penalty.',
  'Range: 0–1. Default: 0.00.',
];

export const PRESENCE_PENALTY_TOOLTIP = [
  'Penalizes tokens that have appeared at all in the recent context, regardless of frequency.',
  'Encourages the model to talk about new topics.',
  'Range: 0–1. Default: 0.00.',
];

// ── DRY Sampling ──

export const DRY_PENALTY_ENABLED = [
  `DRY (Don't Repeat Yourself) sampling penalizes repeated sequences based on their length, using an exponential formula.`,
  'When enabled, the model is less likely to repeat the same sentence or phrase.',
];

export const DRY_MULTIPLIER_TOOLTIP = [
  'Controls how strongly DRY penalizes repeated sequences.',
  'Higher values make the penalty stronger. Set to 0.0 to disable DRY sampling.',
  'Default: 0.00 (disabled).',
];

export const DRY_BASE_TOOLTIP = [
  'The base value used to compute the exponential penalty.',
  'Higher values cause the penalty to grow faster for longer repeats.',
  'Default: 1.75.',
];

export const DRY_ALLOWED_LENGTH_TOOLTIP = [
  'Sets the maximum sequence length that is allowed without penalty.',
  'Shorter repeated sequences below this length are not penalized.',
  'Default: 2.',
];

export const DRY_PENALTY_LAST_N_TOOLTIP = [
  'How many recent tokens to consider for DRY penalty.',
  'Set to 0 to disable, or -1 to use the full context size.',
  'Default: -1 (context size).',
];

export const DRY_SEQUENCE_BREAKERS_TOOLTIP = [
  'Characters that break up repeated sequences.',
  'When a sequence breaker is found, the repeat counter resets.',
  'Default breakers: newline, colon, double-quote, asterisk.',
  'Use "none" to disable all sequence breakers.',
];

// ── Performance / Optimizer ──

export const OPTIMIZATION_MODE_TOOLTIP = [
  'Synapse Optimizer: pick a context size and the optimizer offloads as many layers as the hardware allows for exactly that size.',
  'Manual: set GPU layers and context size yourself.',
  'Llama default (developer only): Synapse solves nothing; llama.cpp picks the placement itself at startup.',
];

export const SYNAPSE_OPTIMIZER_TOOLTIP =
  'Runs the optimizer for the context size on the slider: maximum GPU layers (and tensor placement) for exactly that size.';

export const CUSTOM_TOOLTIP =
  'Switch to manual mode to independently adjust GPU layers and context size.';

export const LLAMA_DEFAULT_TOOLTIP = [
  'Developer only: Synapse runs no optimizer and pins no placement. llama.cpp decides layer offloading itself when the server starts (--n-gpu-layers auto, no tensor overrides).',
  'Context size is still set by Synapse, so the context meter and context shifting stay accurate.',
  'Use it to compare llama.cpp’s built-in fitter against the Synapse Optimizer.',
];

export const GPU_LAYERS_TOOLTIP = [
  'Number of transformer layers offloaded to the GPU (NGL).',
  'More GPU layers increases generation speed but consumes more VRAM.',
  'Setting this too high may cause out-of-memory errors.',
];

export const CONTEXT_SIZE_TOOLTIP = [
  'Maximum number of tokens the model can reference for generating each response.',
  'Larger context allows the model to remember more of the conversation but uses significantly more memory.',
  'Increases both VRAM and RAM usage proportionally.',
  'The gold Maximum Speed marker fused into the track shows the largest context the full model holds on the GPU (fastest); past it, layer parts spill to CPU/RAM. It is measured on your hardware and moves with budgets and memory options.',
];

export const KV_CACHE_OFFLOAD_TOOLTIP = [
  'Whether to store the KV cache on the GPU or in system RAM.',
  'GPU KV cache: faster generation, higher VRAM usage.',
  'System RAM KV cache: saves VRAM but can slow down generation.',
];

export const GPU_LAYERS_AUTO_TOOLTIP = [
  'Lets llama-server decide how many layers to offload to the GPU based on available VRAM at startup.',
  'This option may be helpful for systems that frequently change GPUs.',
  'For the best results on most systems, use the "Synapse Optimizer" mode for quick decisions.',
];

export const K_CACHE_TYPE_TOOLTIP = [
  'Data type for the key cache — stores attention key vectors during generation.',
  'Higher precision (f32 → f16 → bf16): better quality in rare / complex token predictions, higher VRAM usage (up to 2× vs Q4_0).',
  'Lower precision (q8_0 → q4_0 → q4_1 → iq4_nl → q5_0 → q5_1): 2–4× memory reduction with minor perplexity increase (~0.1–0.5 PPL).',
  'Use f16 for quality-sensitive tasks. Use q8_0 for balanced quality/memory. Use q4_0/q4_1 for memory-constrained scenarios.',
];

export const V_CACHE_TYPE_TOOLTIP = [
  'Data type for the value cache — stores attention value vectors during generation.',
  'Value cache is more sensitive to quantization than key cache; lower precision can noticeably affect output quality.',
  'Higher precision (f32 → f16 → bf16): recommended for value cache to maintain generation quality.',
  'Lower precision (q8_0 → q4_0 → q4_1 → iq4_nl → q5_0 → q5_1): frees VRAM at the cost of higher quality degradation than quantizing the key cache.',
  'Consider keeping V Cache at f16 and only quantizing K Cache if memory is tight.',
];

export const FLASH_ATTENTION_TOOLTIP = [
  'Uses flash attention to accelerate inference and reduce memory usage.',
  'On: enables flash attention for supported GPUs.',
  'Off: disables flash attention.',
  'Auto: automatically selects the best mode based on your hardware.',
];

export const MMAP_TOOLTIP = [
  'Memory-maps the model file so the operating system pages it into memory on demand.',
  'Lowers peak RAM usage since only actively used parts need to be loaded.',
  'Disabling this loads the entire model into RAM upfront, which can reduce disk I/O during inference.',
];

export const MLOCK_TOOLTIP = [
  'Locks the model in RAM to prevent the operating system from swapping it to disk.',
  'Ensures consistent performance by avoiding disk I/O delays.',
  'Uses more system RAM and may affect other running applications.',
];

export const REPACK_TOOLTIP = [
  'Repacks the model weights into an optimized layout for better inference speed.',
  'Enabled by default — the conversion is done once at load time, with a small startup delay.',
  'Disable it if you prioritize faster loading or run into memory pressure while loading.',
];

// ── Memory Estimation ──

export const MODEL_WEIGHTS_TOOLTIP =
  "Memory consumed by the model's weight tensors. This is the largest component and scales with model size and quantization.";

export const KV_CACHE_MEM_TOOLTIP =
  'Memory used to store past key and value tensors for the attention mechanism. Scales with context size, batch size, and model depth.';

export const COMPUTE_OVERHEAD_TOOLTIP =
  'Scratch memory reserved for intermediate computations during inference, including temporary buffers and attention scoring matrices.';

export const FILE_BUFFER_TOOLTIP =
  'Memory reserved for file I/O buffering when loading model weights. Primarily used when MMAP is disabled.';

export const LAYERS_MEM_TOOLTIP =
  'Transformer layers and their tensors. On the GPU bar this is what -ngl offloaded; on the RAM bar, the layers below the -ngl cut that stay in system memory. Attention, norms and routing live here — no offload lever moves them on their own.';

export const EXPERTS_MEM_TOOLTIP =
  'MoE expert weights. --cpu-moe keeps every expert in system RAM, where only the few a token activates are read; --n-cpu-moe does that for the first N layers only and leaves the rest on the GPU. The expert cache exists to make those host reads cheaper, and the optimizer only funds it on the all-experts plan.';

export const FFN_MEM_TOOLTIP =
  'Dense feed-forward weights. --n-cpu-ffn keeps the FFN tensors of the first N layers in system RAM without moving the whole layer off the GPU, so attention and the KV cache stay on the device.';

export const OUTPUT_HEAD_MEM_TOOLTIP =
  'The output tensor on the device: output.weight, or a second copy of the embedding when the file ties its embeddings. llama.cpp counts the output slot as one of the offloaded layers.';

export const EMBEDDING_MEM_TOOLTIP =
  'token_embd and every other always-host tensor. The input embedding stays in system memory whatever -ngl says. Tensors --lazy-mode streams from the file are drawn as their own slice, not this one.';

export const LAZY_MEM_TOOLTIP =
  'Weights llama.cpp reads from the file when a token needs them instead of keeping them in system memory (--lazy-mode): the per-layer embedding tables. llama.cpp still reserves them in its host column, so they take room on this track, but they never become resident RAM and are not in the total. Shown hatched for that reason.';

export const MOE_CACHE_MEM_TOOLTIP =
  'The expert cache (--moe-cache-mib): GPU memory holding recently used experts so a cache hit needs no host read. The optimizer funds it only when every expert lives in system memory (--cpu-moe): with some experts pinned, the same VRAM buys a pool over a handful of layers instead of the layers themselves, so this slice is either all of the leftover or nothing. llama.cpp bills it inside the KV column, so it is drawn out of that slice rather than beside it.';

export const MMPROJ_MEM_TOOLTIP =
  'The vision projector: exact weight bytes from its own GGUF file, plus a capped reserve for the encoder buffers. No probe can measure it — the fit binary has no --mmproj — so this figure is analytic, and the optimizer budgets the same number.';

export const VRAM_LABEL_TOOLTIP =
  'Video Memory (GPU) — used when layers are offloaded to the GPU. Running out of VRAM forces CPU fallback and slows inference.';

export const RAM_LABEL_TOOLTIP =
  'System Memory (RAM) — used for model layers kept on the CPU, KV cache, and general computation.';

// ── Settings Page ──

export const MODELS_DIR_TOOLTIP =
  'Directory where model files are stored and downloaded. Models are organized by author and name within this directory.';

export const BACKEND_DIR_TOOLTIP =
  'Directory where the llama.cpp backends (CUDA, Vulkan, CPU) are downloaded and extracted. Defaults to a folder next to the Models Directory.';

export const BACKEND_VERSION_TOOLTIP = [
  'The llama.cpp nightly this Synapse build downloads and is tested against.',
  'An installed backend older than this is behind what Synapse expects and can be updated from its card.',
  'Update state is computed from what is on disk — Synapse never checks GitHub for newer releases.',
];

export const BACKEND_INSTALLED_TOOLTIP = [
  'Everything Synapse finds in the backend directory, plus any install it recorded whose folder is gone.',
  'An update unpacks the new build beside the old one and swaps it in only once it verifies, so a failed download cannot leave you without a backend — and no old build DLLs can be loaded by mistake.',
  'An install from an older Synapse version stays listed and removable.',
];

export const BACKEND_LIST_TOOLTIP = [
  'Every prebuilt llama.cpp backend for this platform, at the version this Synapse pins.',
  'Backends incompatible with your hardware are labelled but still downloadable.',
  'Downloads continue in the background while you use the app.',
];

export const RESOURCE_ALLOCATION_TOOLTIP = [
  'Automatic: fit models to live free memory via llama.cpp — no fixed budgets, no sliders.',
  'Manual: reserve fixed RAM and VRAM budgets with the sliders below. Switching modes re-optimizes profiles.',
];

export const ESTIMATOR_TIMEOUT_TOOLTIP = [
  'Wall-clock budget in seconds for a single estimator run (llama-fit-params).',
  'Covers model measuring and fitting, including multi-probe searches. Applies to future runs.',
  'Default: 100.',
];

export const SERVER_TIMEOUT_TOOLTIP = [
  'Wall-clock budget in seconds for a model load: how long to wait for llama-server to become ready.',
  'Very large models can take minutes. Applies to future loads.',
  'Default: 200.',
];

export const VRAM_HEADROOM_TOOLTIP = [
  'Free VRAM left untouched on each GPU when fitting a model, in MB.',
  'Lower values pack tighter (faster, less headroom for driver spikes); higher values are safer.',
  'Applies in both automatic and manual allocation. Default: 512.',
];

export const MEMORY_ALLOCATOR_TOOLTIP = [
  'Controls how much RAM and VRAM Synapse is allowed to reserve for the inference engine.',
  'Setting this too high may cause system instability or out-of-memory errors.',
  'Setting this too low limits the model size and context length you can use.',
];

// ── Draft Model (Speculative Decoding) ──

export const DRAFT_MODEL_TOOLTIP = [
  'Speculative decoding uses a smaller "draft" model to generate candidate tokens that the main model verifies in parallel.',
  'This can significantly speed up generation when the draft model is much faster while maintaining output quality.',
];

export const SPEC_TYPE_TOOLTIP = [
  'The speculative decoding strategy to use. Multiple types can be combined.',
  'draft-simple: Uses an external draft model (GGUF file).',
  "draft-mtp: Uses the main model's internal MTP (Multi-Token Prediction) heads — no external model needed.",
  'draft-eagle3: Uses an EAGLE3 draft head from an external draft model. Unlike MTP, the target file does not carry these heads.',
  'draft-dflash / draft-dflash2 / draft-dspark / draft-lilicorr: Block-drafting heads from an external draft model. They share one draft file and cannot be combined with each other.',
  'ngram-simple / ngram-map-k / ngram-map-k4v / ngram-mod / ngram-cache: N-gram based draft strategies that extract candidates from the prompt context — no external model needed.',
  'Set to "none" to disable speculative decoding.',
];

export const SPEC_TYPE_DFLASH_TOOLTIP = [
  'DFlash, DFlash2, DSpark and LiliCorr are one family of block-drafting heads with different extra heads on top (none, selector, Markov, scorer).',
  'All four read the same kind of draft GGUF and share a single draft context, so selecting one clears the others — llama.cpp treats the combination as an error.',
  'The type has to match the draft file. A mismatch is a startup error ("the draft model does not match the type"), not a fallback.',
];

export const MTP_DRAFT_TOOLTIP = [
  "Uses the model's own Multi-Token Prediction heads to draft tokens — no extra model needed.",
  'Only models published with MTP heads have them; llama.cpp cannot load a draft head a file does not contain.',
];

export const DRAFT_N_MAX_TOOLTIP = [
  'Maximum number of tokens the draft model generates per speculative step (--spec-draft-n-max).',
  'Higher values give more opportunity for speedup but increase verification overhead.',
  'Range: 1–16. Default: 3.',
];

export const DRAFT_N_MIN_TOOLTIP = [
  'Minimum number of draft tokens per step (--spec-draft-n-min).',
  'Lower values adapt better to uncertain contexts but reduce draft ceiling.',
  'Range: 0–16. Default: 0.',
];

export const DRAFT_P_SPLIT_TOOLTIP = [
  'Probability of splitting to a new draft when the original candidate is rejected (--draft-p-split).',
  'Higher values produce more new candidates, improving chances of acceptance.',
  'Range: 0.0–1.0. Default: 0.10.',
];

// ── Mixture of Experts (MoE) ──

export const CPU_MOE_TOOLTIP = [
  'Keeps all Mixture of Experts (MoE) weights in the CPU memory (--cpu-moe).',
  'When enabled, only non-MoE layers like attention are offloaded to the GPU.',
  'Useful for large MoE models when VRAM is limited.',
];

export const N_CPU_MOE_TOOLTIP = [
  'Keeps the MoE weights of the first N layers in the CPU (--n-cpu-moe).',
  'Layers beyond N will have their MoE weights on the GPU.',
  'The Synapse Optimizer never proposes this: a partial spill keeps most experts pinned and spends the VRAM it frees on a small expert cache. It is a raw override — set it and the optimizer leaves it alone.',
  'Default: 0.',
];

export const N_CPU_FFN_TOOLTIP = [
  'Keeps the dense FFN weights of the first N layers in CPU memory (--n-cpu-ffn).',
  'The dense-model counterpart of N CPU MoE: it frees GPU memory without moving a whole layer off the GPU, at the cost of host bandwidth.',
  'The Synapse Optimizer never proposes it: a dense placement comes from llama.cpp’s own fitter, and on a MoE that VRAM is spent on the expert cache instead. A manual value is a raw override — set it and the optimizer measures with it.',
  'Default: 0.',
];

export const MOE_CACHE_MIB_TOOLTIP = [
  'GPU-resident cache for the experts kept in CPU memory, in MiB (--moe-cache-mib).',
  'llama.cpp caps it at the expert bytes actually spilled, so it only does something when CPU MoE or N CPU MoE spills experts.',
  'The Synapse Optimizer funds it on its --cpu-moe plan and gives it every byte of VRAM the spill freed; a manual value is a cap, not an instruction.',
  'Default: 0 (disabled).',
];

export const MOE_CACHE_CPU_SHARE_TOOLTIP = [
  'Share of expert-cache misses the CPU computes from host experts instead of uploading them to the GPU (--moe-cache-cpu-share).',
  'It moves no cache out of VRAM: it decides who computes a miss, trading GPU uploads against CPU compute.',
  'Range: 0.0–1.0. Default: 0.00.',
];

export const LAZY_MODE_TOOLTIP = [
  'Reads certain tensors (for example per-layer embeddings) from disk on demand instead of keeping them resident (--lazy-mode).',
  'auto: on, but only for tensors larger than 4 GiB. on: always. off: never.',
  'The file is read through the OS page cache; where it cannot be mapped, the tensor is loaded into RAM in full instead. The RAM bar draws these bytes hatched and leaves them out of its total.',
];

export const DRAFT_P_MIN_TOOLTIP = [
  'Minimum probability for a greedy draft token to be accepted (--draft-p-min).',
  'Higher values make acceptance stricter, potentially reducing speedup but improving quality.',
  'Range: 0.0–1.0. Default: 0.00.',
];

// ── Server Host / Port ──

export const HOST_TOOLTIP = [
  'The host address the inference server binds to (--host).',
  'Use "127.0.0.1" to listen only on localhost.',
  'Use "0.0.0.0" to allow connections from any network interface.',
  'Default: 127.0.0.1',
];

export const PORT_TOOLTIP = [
  'The port the inference server listens on (--port).',
  'Change this if the default port 9931 conflicts with another service.',
  'Default: 9931',
];

// ── Custom Flags / Manual Launch (Server Settings) ──

export const CUSTOM_FLAGS_TOOLTIP = [
  'One flag line per row — each row is a raw llama-server argument string.',
  'Examples: "--verbose" (no value), "--threads 4" (flag with value), \'--foo "bar baz"\' (quoted value).',
  'Rows are split with shell-like quoting; empty rows are ignored.',
  'A row that names a flag Synapse sets replaces it, so the value the server starts with is the one you typed.',
];

export const MANUAL_LAUNCH_TOOLTIP = [
  'When enabled, the full launch command you type completely replaces Synapse’s automatic argument generation.',
  'Include everything needed: --model, --ctx-size, --n-gpu-layers, --host, --port, etc. No automatic injection is done.',
  'You may paste "llama-server ..." or just the arguments. The preview shows “Manual” with the model filename.',
  'Invalid commands will cause the server to fail to start — this is intentional; fix the command and reload.',
];

export const CUSTOM_FLAGS_PAGE_TOOLTIP = [
  'Add arbitrary llama-server flags not exposed elsewhere in the UI.',
  'Each row is one logical flag entry. Rows without values (e.g. --verbose) are valid.',
  'Values with spaces must be quoted. A row replaces the Synapse flag it names instead of being added next to it.',
  'Aliases count as the same flag (-ctk and --cache-type-k), and so do a bool pair (--ui overrides --no-ui).',
  'Synapse reads back what a row pins: Host/Port, --ctx-size and --api-key change where it connects, the context meter and the key it sends.',
  'llama.cpp has no --no-metrics, so --metrics can only be dropped with a manual launch command.',
];

// ── External Server (Server Settings) ──

export const EXTERNAL_SERVER_TOOLTIP = [
  'Connect to an already-running v1-compatible server (e.g. llama-server on another machine) instead of launching a local one.',
  'Synapse never starts, stops, or restarts an external server — it only connects to it.',
  'Host, port, CORS, launch flags and the optimizer do not apply; the remote server owns all of that.',
];

export const EXTERNAL_URL_TOOLTIP = [
  'Base URL of the external server, e.g. "http://192.168.1.50:8080" or "https://llm.example.com".',
  'Shorthand like "192.168.1.50:8080" is accepted and treated as http://.',
  'Synapse appends /health, /v1/chat/completions and friends itself — do not include API paths.',
];

export const EXTERNAL_API_KEY_TOOLTIP = [
  'Optional Bearer token sent with every request, for servers started with --api-key or similar auth.',
  'Stored encrypted via the operating system keyring (never in the profile, localStorage, or .synprofile exports).',
  'Leave blank to keep a saved key; use Clear to remove it.',
];

export const EXTERNAL_MODEL_TOOLTIP = [
  'The model id sent as the "model" field in every /v1/chat/completions request.',
  'Required by OpenAI-style endpoints (e.g. "gpt-4o-mini"); llama.cpp servers ignore it and serve whatever model they loaded.',
  'Leave blank for llama-server; set it when the endpoint rejects requests without a model.',
];

export const EXTERNAL_CTX_TOOLTIP = [
  'The context window Synapse assumes for this server — drives the usage bar and context shifting.',
  'llama.cpp servers report their real n_ctx automatically via /props; this setting overrides that when changed.',
  "Set it to the server's actual limit for endpoints that do not report one (OpenAI: e.g. 128000).",
];

export const EXTERNAL_VISION_TOOLTIP = [
  'Whether this server can be sent images — decides if you can attach images and videos in chat.',
  'Synapse asks the server when the profile loads, and falls back to treating it as text-only when the server says nothing.',
  'Override it here when the server cannot be asked, or answers wrongly.',
];

export const EXTERNAL_VISION_AUTO_TOOLTIP = [
  'Ask the server when the profile loads.',
  'llama.cpp reports its vision modality on /props; OpenAI-style endpoints report image input on /v1/models.',
  'A server that answers neither — many proxies, and most hosted APIs — is treated as text-only until you choose here.',
];

export const EXTERNAL_VISION_ON_TOOLTIP = [
  'Always allow images and videos for this profile, even if the server reports no vision.',
  'Use it for endpoints Synapse cannot interrogate, such as gpt-4o behind a proxy.',
  'The server still has to accept the image; a model that cannot see one answers oddly or rejects the request.',
];

export const EXTERNAL_VISION_OFF_TOOLTIP = [
  'Never allow images or videos for this profile — documents only.',
  'Overrides a server that claims vision but cannot actually use it.',
];

// ── CORS (Server Settings) ──

export const CORS_ORIGINS_TOOLTIP = [
  'Which web pages may call this server from a browser.',
  'By default only pages served by this server itself can call it. A web app running somewhere else is turned away until you list its address here.',
  'Write the address without http:// and without a port, for example 127.0.0.1 or my-pc.local. Separate several addresses with commas, or use * to allow any web page.',
  'Allowing any web page means a page you happen to open could send requests to this server, so keep this short and use a Server API key.',
];

// ── Server security ──

export const MEDIA_PRIVATE_URLS_TOOLTIP = [
  'Whether the server may load files from addresses on your own network.',
  'On: a message can show an image or file hosted on this machine or another device on your network.',
  'Off: those addresses are refused and media is only loaded from the public internet.',
  'Only applies to web addresses inside a message. Files you attach directly are always loaded.',
];

export const LOCAL_API_KEY_TOGGLE_TOOLTIP = [
  'Whether this server asks for a key before it answers.',
  'On: every request has to carry the key. Synapse sends it automatically, and any other program that connects needs it too.',
  'Off: any program on this computer can use the server. Turning this off also removes the saved key, so turning it back on means making a new one.',
];

export const LOCAL_API_KEY_TOOLTIP = [
  'A password the server requires before it answers any request.',
  'Synapse sends it automatically to the server it starts for you. It is saved on this computer and never written into your profile file or an export.',
  'A model that is already loaded keeps using the key it started with, so changing this takes effect the next time the model loads.',
  'A server that other computers can reach turns its tools off when no password is set, so add one if you share the server.',
  'Leave it blank if only this machine uses the server. If you start the server yourself, use the password field on the External Server page instead.',
];

export const LOCAL_API_KEY_MANUAL_TOOLTIP = [
  'Turn this on to type the key yourself instead of letting Synapse make one.',
  'Use it when another program already has a key that this server must accept.',
  'Leave it off to have Synapse generate and store the key for you.',
];

export const UNAUTHENTICATED_TOOLS_TOOLTIP = [
  'Whether the server may be used without a password when other computers can reach it.',
  'On: requests work with no password and the server keeps its tools available.',
  'Off: every request has to carry the password.',
  'Anyone who can reach the server could then use its tools, so only turn this on for a network you trust.',
];

export const CORS_METHODS_TOOLTIP = [
  'Comma-separated list of allowed HTTP methods for CORS preflight requests (--cors-methods).',
  'Default: GET, POST, DELETE, OPTIONS.',
];

export const CORS_HEADERS_TOOLTIP = [
  'Comma-separated list of allowed HTTP headers for CORS requests (--cors-headers).',
  'Set to * to allow any header.',
  'Default: *',
];

export const CORS_CREDENTIALS_TOOLTIP = [
  'Whether to allow credentials (cookies, authorization headers) in CORS requests (--cors-credentials).',
  'When enabled and cors-origins is *, the Origin header is echoed back and credentials are always allowed.',
  'Default: enabled.',
];

// ── Context Shift ──

export const CONTEXT_SHIFT_ENABLED_TOOLTIP = [
  'When enabled, old conversation messages are automatically cleared from the model context after a response finishes, if the context window is running low.',
  'Messages stay visible in the chat, but the model no longer "sees" them beyond the cutoff.',
  'An "Active Context" divider marks where the cutoff is.',
  'Default: disabled.',
];

export const CONTEXT_SHIFT_TOKENS_REMAINING_TOOLTIP = [
  'The shift triggers when fewer than this many tokens remain in the context window after a response.',
  'Lower values trigger the shift closer to the limit.',
  'Default: 4096.',
];

export const CONTEXT_SHIFT_TOKENS_TO_SHIFT_TOOLTIP = [
  'How many tokens each shift removes, oldest context first, until the context fits again.',
  'Entries are split when the amount lands mid-message. Repeated shifts each remove this amount.',
  'Default: 8192.',
];

export const CONTEXT_SHIFT_PRESERVE_ATTACHMENTS_TOOLTIP = [
  'When enabled, images and other attachments inside cleared messages are kept in the model context.',
  'Only the text of cleared messages is dropped.',
  'Default: enabled.',
];

export const CONTEXT_SHIFT_SUMMARIZATION_ENABLED_TOOLTIP = [
  'Reserved for future use. When implemented, cleared messages will be replaced with a short summary so the model retains key context.',
  'The summarization options below are saved now but have no effect yet.',
  'Default: disabled.',
];

export const CONTEXT_SHIFT_SUMMARIZATION_MESSAGE_TOOLTIP = [
  'Reserved for future use. The prompt used to generate the summary of cleared messages.',
  'Saved for now; has no effect yet.',
];

export const CONTEXT_SHIFT_SUMMARIZATION_THINKING_BUDGET_TOOLTIP = [
  'Reserved for future use. The token budget for the model to "think" while writing the summary.',
  'Saved for now; has no effect yet.',
  'Default: 4096.',
];

export const CONTEXT_SHIFT_MID_CHAT_ENABLED_TOOLTIP = [
  'When enabled, the shift can trigger while a response is still generating, not only after it finishes.',
  'Generation pauses, the oldest context is cleared (splicing the front of the in-progress response only if the minimum requires it), then generation continues from the remaining text.',
  'The in-progress user message is always kept.',
  'Default: disabled.',
];
