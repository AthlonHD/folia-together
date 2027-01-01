import { afterEach, expect, it, vi } from 'vitest';
import { useTogetherUpdateCheck } from '../../../src/components/app/togetherUpdate/useTogetherUpdateCheck';

const settings = vi.hoisted(() => ({ togetherUpdateAutoCheck: true }));
vi.mock('react', () => ({ useEffect: (effect: () => void) => effect() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: String }) }));
vi.mock('../../../src/stores/useTogetherUpdateSettingsStore', () => ({
    useTogetherUpdateSettingsStore: (select: (state: typeof settings) => boolean) => select(settings),
}));
vi.mock('../../../src/stores/useStatusMessageStore', () => ({ setStatusMessage: vi.fn() }));
vi.mock('../../../src/components/app/togetherUpdate/buildCommit', () => ({ getBuildCommit: () => 'abcdef0' }));

afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

it.each([
    ['darwin', true, 0],
    ['win32', false, 0],
    ['win32', true, 1],
] as const)('startup update check on %s with preference %s', async (platform, enabled, calls) => {
    vi.useFakeTimers();
    settings.togetherUpdateAutoCheck = enabled;
    const check = vi.fn().mockResolvedValue({ status: 'upToDate' });
    vi.stubGlobal('window', { electron: { platform, togetherUpdate: { check } }, setTimeout, clearTimeout });
    useTogetherUpdateCheck();
    await vi.runAllTimersAsync();
    expect(check).toHaveBeenCalledTimes(calls);
});
