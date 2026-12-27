import { useState } from 'react';
import { Hammer } from 'lucide-react';
import CompileBackendModal from '../CompileBackendModal';
import { appNavigate } from '../../utils/appNavigate';

/**
 * The "compile llama.cpp here" option, offered on every backend surface:
 * Settings ▸ Backend, the onboarding backend page, and the onboarding final
 * confirmation. It renders as one of the backend cards and opens the same
 * compile pipeline the developer menu drives — one modal, one main-process
 * pipeline, no dev-only special case.
 *
 * `recommended` moves the card's badge (used when no prebuilt binary fits
 * the machine, where compiling is the honest first choice), and `onOpened`
 * lets a host notice that the user engaged with the option — the setup
 * gating reads that.
 */
interface CompileBackendEntryProps {
  recommended?: boolean;
  onOpened?: () => void;
}

export default function CompileBackendEntry({
  recommended,
  onOpened,
}: CompileBackendEntryProps) {
  const [open, setOpen] = useState(false);

  const openModal = () => {
    setOpen(true);
    if (onOpened) onOpened();
  };

  // The modal's "Backend settings" escape leaves for that page. From inside
  // onboarding that also closes the setup wizard: asking to manage backends
  // elsewhere is the user saying setup is finished around them, and leaving
  // the wizard up over another page would strand it. (The done screen's
  // Finish button is not on that list — it just closes the modal.)
  const leaveTo = (route: string) => {
    setOpen(false);
    window.dispatchEvent(new Event('onboarding:leave'));
    appNavigate(route);
  };

  return (
    <>
      <button
        type="button"
        className="onb-backend-card onb-compile-entry"
        onClick={openModal}
      >
        <span className="onb-backend-card-icon">
          <Hammer size={24} strokeWidth={2} />
        </span>
        <span className="onb-backend-card-body">
          <span className="onb-backend-card-title-row">
            <span className="onb-backend-card-title">Compile llama.cpp</span>
            {recommended && (
              <span className="onb-backend-recommended">Recommended</span>
            )}
          </span>
          <span className="onb-backend-card-sublabel">
            Build the backend on this machine — Synapse installs the build tools
            and GPU toolkits it needs, and the result sits beside the downloaded
            ones.
          </span>
        </span>
      </button>
      {open && (
        <CompileBackendModal
          onClose={() => setOpen(false)}
          onOpenSettings={() => leaveTo('/settings')}
        />
      )}
    </>
  );
}

CompileBackendEntry.defaultProps = {
  recommended: false,
  onOpened: undefined,
};
