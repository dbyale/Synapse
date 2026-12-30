# Startup

- Setup opens automatically on launch when `onboardingCompleted` is absent and no profiles are stored
- Completing the final setup page stores `onboardingCompleted`
- Cancelling or quitting before completion leaves the marker unset, so setup opens again on the next launch
- Existing stored profiles are treated as already set up
- Restart Onboarding remains available from the menu

# Pages:

## SetupExperiencePage.tsx

- Introduction
- Select Setup Experience
  - Preferance temporarily saved for setup options

## BackendSetupPage.tsx

- Inform users that installation will continue in background after continuing
- Show and pick install location
- Display all detected backends
  - MacOS
    - Apple Silicon or Non-Apple Silicon
  - x64/arm64 variants
  - Ubuntu/Windows variants
    - Show warning if non-Ubuntu distro
      - Prebuilt binaries may not work and custom builds may be required
      - https://github.com/ggml-org/llama.cpp/blob/master/docs/build.md
  - CUDA
    - When NVIDIA GPU detected
    - Version 12.4 (12.x Requires driver >= 525, < 580)
      - Display warning at end if driver below 525
    - Version 13.4 (13.x Requires driver >= 580)
      - Display warning at end if driver below 580
      - Automatically check for and delete 12.4 after installation
  - OpenCL
    - When Qualcomm Adreno detected
  - HIP/ROCm
    - Shown as optional dependency for advanced users
  - OpenVINO
    - Shown as optional dependency for advanced users
    - Enables NPU support
      - Will require custom code
    - Experimental Tag
  - Custom
    - Allow user to set path to their own binary
  - Vulkan
    - Always downloaded as backup
  * Ensure that laptops with disabled GPU still detect properly

## SystemSetupPage.tsx

- Show install locations from Settings Page (Models / Backend directories) — exact parity with Settings → System → Application Setup
- Show system resource allocator from Settings Page (RAM + VRAM MemorySlider, buffered save on Continue)

## PythonSetupPage.tsx

- Install a private, app-managed CPython runtime (pinned python-build-standalone
  release, verified by SHA-256) into a Synapse-managed folder
- Default to the managed runtime; never silently use system Python as long as a
  managed build is available for the platform
- Show and pick install location (parity with System → Application Setup)
- Show both runtimes as selectable cards (managed by Synapse / system Python on PATH)
  - Unavailable runtimes are visibly disabled
  - Choosing system Python saves `pythonRuntime: 'system'` and warns that some
    systems block pip installs (PEP 668)
  - Choosing the managed runtime saves `pythonRuntime: 'managed'` and installs
    it if needed
- Install the shared tool-library manifest (NumPy, Pandas, SciPy, scikit-learn,
  statsmodels, SymPy, Matplotlib, Pillow, NetworkX, Requests, HTTPX, ddgs,
  MarkItDown pinned for managed-runtime compatibility) into the selected runtime
  - Libraries install automatically once the runtime is ready
  - Progress is grouped by category, with counts and per-package state
  - Failures do not block Continue and can be retried in place
- Inform users that installation will continue in background after continuing
- If the selected runtime disappears (e.g. uninstalled), fall back to the other
  runtime and surface a warning instead of failing tool calls

## SecuritySetupPage.tsx

- Show Security Settings from Settings Page (disableExternalReadmes)

## ProfessionsSetupPage.tsx

- List of use-cases for AI
- Preferences temporarily saved to prepare profile options

## ProfileSelectionPage.tsx

- Categories available from profession selection
  - Categories and options come from `src/data/setup-profiles/manifest.json`
  - Each option points at a profile ID in the bundled `.synprofile` collections
  - MVP setup uses one General Chatbot category with Fast and Expert options
  - Every profession maps to the General Chatbot category
- Multiple options can be selected within a category
- Already installed models are detected and shown as Installed, and their files are excluded from the download total
- Unchecked options show their incremental download size, or +0.0 GB when shared files are already selected
- Model names and repository links stay hidden on the option cards
- File sizes are resolved on demand from HuggingFace's repository tree and cached locally for 24 hours
  - Sizes are never hardcoded in the setup catalog
  - Missing sizes show `Calculating…`, then `Size unavailable` if the API cannot resolve them
- Total download size is shown to one decimal place, with an expandable breakdown of each model and projector
- The total is shown against the free space on the models directory volume, e.g. `12.3 GB / 214.5 GB free`
  - Either figure switches to TB once it reaches 1024 GB, e.g. `1.2 TB / 1.8 TB free`
  - Free space comes from the main process (`system:disk-space`), measured with `fs.statfsSync` and falling back to `systeminformation`
  - The download figure is green when it fits comfortably, yellow when it uses over 75% of the volume or leaves under 10 GB, and red when it cannot fit
  - A 5% headroom is reserved to cover merging split GGUF parts
  - Tight and insufficient totals add a note under the pill; the download figure is never shown when free space cannot be measured
- Starting a download checks local models first and skips files that are already installed
- Simple and Advanced require at least one option selected to continue

## VoiceSetupPage.tsx

- Shown on the Advanced and Custom paths, between ProfileSelectionPage and
  ModelDownloadPage: the question "do you want to speak to Synapse?" is asked
  before anything is downloaded, and the download that question commits has the
  rest of setup to make progress in
- Selecting a recogniser is only a choice. Nothing is transferred and nothing is
  written down until Continue, which stores the choice — the assistants screen is
  what then starts the transfer, so closing setup from this page leaves nothing
  downloaded and nothing queued
- Two recognisers, both from the llama.cpp maintainers' GGUF collections, each
  always paired with its own audio projector — a speech model without its
  projector loads and then hears nothing, so there is no half-download to offer
  - `Qwen3 ASR 0.6B` (preselected, Recommended)
  - `Qwen3 ASR 1.7B`
- Multi-select; nothing selected is allowed and Continue is never disabled. Voice
  input can be added later in Settings, and no page of setup waits for it
- Already-installed pairs read as Installed and cost nothing
- Reusing the assistant page's disk pill: the voice total against free space on
  the models volume, with the same green/yellow/red thresholds and an
  expandable model + projector breakdown
- A selected card carries a status line only when there is a transfer to report
  (`Downloading … / … GB`, `Download failed`); a fresh choice shows none
- Deselecting a recogniser whose download is already running cancels it and drops
  it from the stored choice, so it stops spending the bandwidth of a download the
  user just declined

## ModelDownloadPage.tsx

- Downloads are grouped by model rather than by individual category option
- Options sharing a model are shown together in the download list
- Model names are shown; filenames and repository links stay hidden
- Download bars use combined downloaded and total bytes across the model and projector
- Each model group mirrors the download manager actions: retry, resume, and cancel
- Cancelling asks for confirmation, lists the affected profiles, and discards those profiles from the selection
- Groups switch to Installed once the downloaded files are verified locally
- Inform user that downloads will continue in the background
- Custom can continue without selected assistants or model downloads
- Voice rows chosen on the voice page appear in the same list, with a microphone
  icon, and their cancel button removes the recogniser from the selection instead
  of asking about profiles
- Voice transfers begin when this screen mounts, which is the moment the voice
  page's Continue commits the choice
- Back from this screen to the voice page releases voice rows: their transfers
  stop and the stored choice goes with them, because the page being returned to
  only commits a choice when it is continued again
- Simple path: on reaching this screen it decides about voice input by itself,
  since it never sees the voice page
  - Installs `Qwen3 ASR 0.6B` (model + projector) when the models volume would
    still have at least 10 GB free after the assistant downloads that just
    started are accounted for
  - Unreadable free space, or an assistant download whose size cannot be
    resolved, means no automatic install — arithmetic is not done on a guess
  - A skipped install is stated on the screen rather than left silent
  - Assistant readiness, and the Continue gate, ignore voice rows entirely

## ServerSetupPage.tsx

- Host/Port/CORS Settings from Settings Page (Host, Port, CORS Origins/Methods/Headers/Credentials — exact parity with Settings → Server)

## ChatSetupPage.tsx

- Show Chat Settings from Settings Page (autoOpenThinking / autoCloseThinkingDone + launchServerAutomatically)
- Finishing setup launches the selected profile once even when auto-launch is disabled; the saved preference is unchanged

## FinalInstallPage.tsx

- Show llama binary install progress
- Show Python runtime install progress
- Show Python tool-library install progress
  - `completed / total` libraries, with the package currently installing
  - Failed libraries are listed as warnings with Retry
  - Library failures never block profile readiness
- Show warnings
  - Non-Ubuntu compatibility warning
  - NVIDIA Driver update warning
  - Any dependency (binary) failure warnings with Retry
    - Failed to download
    - Failed to allocate space
- Show model download progress
  - A recogniser still coming down is listed with the assistants, and never
    gates Proceed: voice input is the one setup download Synapse does not wait for
- List any profiles which are ready for use
- Final Proceed Button
  - Simple and Advanced require at least one profile ready
  - Custom may proceed without a ready profile
  - Launches the selected profile after setup completes, regardless of the auto-launch setting

# Voice Input

- Voice input is the one setup download Synapse does not wait for: Proceed works
  while a recogniser is still downloading, and the microphone appears when it lands
- The chosen recognisers are stored (`onboardingVoiceSelection`) rather than kept
  in the wizard, because the choice has to outlive it — that record is what
  resumes an interrupted download on the next launch and what later creates the
  voice profile
- The reconciler that turns a finished pair into a profile is mounted at the top of
  the renderer, not in the wizard, so a recogniser that lands after setup closed
  still produces its profile in the same session
- A voice profile is created only when the model **and** its projector are both
  on disk, so Settings never offers a recogniser that fails when the microphone
  opens
- The profile spells out the settings it was installed with — CPU-only (GPU
  Layers 0), 2048 context, unloaded 15 seconds after the last take, language
  detected automatically — rather than leaving them to the app's defaults
- When both recognisers were asked for, the larger one owns the global voice
  profile
  - The smaller one never takes the global slot while the larger is still
    downloading, however the two finish relative to each other
  - It is promoted only once the larger has actually failed or been cancelled,
    and the larger reclaims the slot if it later completes
- A voice profile the user retuned in Settings is left alone; a finishing
  download never overwrites it, and the global slot is only ever moved between
  profiles this catalog could have created
- Downloads from the Models page create no profiles and change no global voice
  profile — the whole flow keys off the stored setup choice
- Cancelling a voice download removes the choice from the stored record, so no
  profile appears for a model the user refused

# Profile Import / Export

- Profiles can be exported individually from the Edit Profile modal
- Export writes a `.synprofile` JSON file containing profile settings and HuggingFace model/projector download links
- Runtime-only fields such as memory estimates and fitted tensor placement are omitted
- Import validates the format, version, and model paths before adding profiles
- Import always adds profiles; duplicate titles get a Copy suffix and colliding IDs are regenerated
- Unknown tools are removed and imported profiles are placed at the top of the list

# Simple Path

- Install backends + python in background
- Install the managed Python runtime even when a system Python exists, then
  install the shared tool libraries in the background; libraries never gate
  profile downloads or the final Proceed button
- Install the 0.6B recogniser when the disk can afford it, without asking; voice
  input is skipped with a note when it cannot

1. ProfessionsSetupPage
2. ProfileSelectionPage
3. ModelDownloadPage
4. FinalInstallPage

# Advanced Path

- Install backends in background

1. SystemSetupPage
2. ProfessionsSetupPage
3. ProfileSelectionPage
4. VoiceSetupPage
5. ModelDownloadPage
6. PythonSetupPage
7. ChatSetupPage
8. FinalInstallPage

# Custom Path

1. BackendSetupPage
2. SystemSetupPage
3. ProfessionsSetupPage
4. ProfileSelectionPage
5. VoiceSetupPage
6. ModelDownloadPage
7. PythonSetupPage
8. ServerSetupPage
9. SecuritySetupPage
10. ChatSetupPage
11. FinalInstallPage
