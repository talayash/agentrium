import { useAppStore, DEFAULT_ACCENT_COLOR } from '../../../store/appStore';
import { PageHeader, PageSection, SettingRow, Segmented, Toggle } from '../SettingRow';
import { registerSetting } from '../index';

const cat = { group: 'appearance-behavior', page: 'appearance' } as const;
registerSetting({ category: cat, id: 'theme',       label: 'Theme',          keywords: ['dark', 'light', 'auto'] });
registerSetting({ category: cat, id: 'density',     label: 'Density',        keywords: ['compact', 'comfortable', 'spacious'] });
registerSetting({ category: cat, id: 'colorful-folders', label: 'Colorful folder icons', keywords: ['folder', 'icons', 'material', 'color', 'tree'] });
registerSetting({ category: cat, id: 'accent',      label: 'Accent color',   keywords: ['hex', 'color', 'stripe'] });
registerSetting({ category: cat, id: 'font-scale',  label: 'UI font scale',  keywords: ['zoom', 'size', 'font'] });
registerSetting({ category: cat, id: 'reduce-motion', label: 'Reduce motion',keywords: ['animation', 'a11y', 'accessibility'] });
registerSetting({ category: cat, id: 'status-bar',    label: 'Status bar',     keywords: ['minimal', 'chrome', 'bottom', 'hide'] });
registerSetting({ category: cat, id: 'tab-activity',  label: 'Tab activity',   keywords: ['minimal', 'indicator', 'dot', 'busy', 'hide'] });
registerSetting({ category: cat, id: 'compact-titlebar', label: 'Compact title bar', keywords: ['minimal', 'brand', 'chrome', 'hide'] });
registerSetting({ category: cat, id: 'context-meter', label: 'Context window meter', keywords: ['context', 'tokens', 'compact', 'usage'] });
registerSetting({ category: cat, id: 'usage-limits', label: 'Usage limits', keywords: ['quota', 'limit', 'reset', 'resume', 'codex', 'claude', 'weekly', '5-hour'] });
registerSetting({ category: cat, id: 'claude-context-window', label: 'Claude context window', keywords: ['context', '1m', '200k', 'tokens', 'window size'] });

// Apple system palette: blue, green, purple, orange, red.
const ACCENT_PRESETS = ['#007AFF', '#34C759', '#AF52DE', '#FF9500', '#FF3B30'];

export default function AppearancePage() {
  const themeMode = useAppStore((s) => s.themeMode);
  const uiDensity = useAppStore((s) => s.uiDensity);
  const colorfulFolderIcons = useAppStore((s) => s.colorfulFolderIcons);
  const accentColorHex = useAppStore((s) => s.accentColorHex);
  const uiFontScale = useAppStore((s) => s.uiFontScale);
  const uiReduceMotion = useAppStore((s) => s.uiReduceMotion);
  const showStatusBar = useAppStore((s) => s.showStatusBar);
  const showTabActivity = useAppStore((s) => s.showTabActivity);
  const contextMeterEnabled = useAppStore((s) => s.contextMeterEnabled);
  const setContextMeterEnabled = useAppStore((s) => s.setContextMeterEnabled);
  const claudeContextWindow = useAppStore((s) => s.claudeContextWindow);
  const usageLimitsEnabled = useAppStore((s) => s.usageLimitsEnabled);
  const setUsageLimitsEnabled = useAppStore((s) => s.setUsageLimitsEnabled);
  const claudeQuotaEnabled = useAppStore((s) => s.claudeQuotaEnabled);
  const setClaudeQuotaEnabled = useAppStore((s) => s.setClaudeQuotaEnabled);
  const setClaudeContextWindow = useAppStore((s) => s.setClaudeContextWindow);
  const compactTitleBar = useAppStore((s) => s.compactTitleBar);
  const {
    setThemeMode, setUiDensity, setColorfulFolderIcons, setAccentColorHex, setUiFontScale, setUiReduceMotion,
    setShowStatusBar, setShowTabActivity, setCompactTitleBar,
  } = useAppStore.getState();

  return (
    <div>
      <PageHeader title="Appearance" description="Theme, density, accent color, UI font." />

      <PageSection title="Theme">
        <SettingRow label="Theme">
          <Segmented
            value={themeMode}
            onChange={setThemeMode}
            options={[
              { value: 'dark',  label: 'Dark' },
              { value: 'light', label: 'Light' },
              { value: 'auto',  label: 'Follow system' },
            ]}
          />
        </SettingRow>
        <SettingRow label="Density" description="Row spacing across the app.">
          <Segmented
            value={uiDensity}
            onChange={setUiDensity}
            options={[
              { value: 'compact',     label: 'Compact' },
              { value: 'comfortable', label: 'Comfortable' },
              { value: 'spacious',    label: 'Spacious' },
            ]}
          />
        </SettingRow>
        <SettingRow
          label="Colorful folder icons"
          description="When off, all folders use one yellow icon (matches the sketch). When on, folders like .git, node_modules, docs get material-icon-theme's per-name colors."
        >
          <Toggle value={colorfulFolderIcons} onChange={setColorfulFolderIcons} />
        </SettingRow>
        <SettingRow label="Accent color">
          <div className="flex gap-2 items-center">
            {ACCENT_PRESETS.map((c) => (
              <button
                key={c}
                onClick={() => setAccentColorHex(c)}
                style={{ background: c }}
                className={`w-5 h-5 rounded-full transition-transform ${
                  accentColorHex.toLowerCase() === c.toLowerCase()
                    ? 'ring-2 ring-[rgb(var(--text-primary))] ring-offset-2 ring-offset-[var(--elevation-0)] scale-110'
                    : 'hover:scale-105'
                }`}
                aria-label={`Accent ${c}`}
              />
            ))}
            <input
              type="color"
              value={accentColorHex}
              onChange={(e) => setAccentColorHex(e.target.value)}
              className="w-7 h-6 bg-transparent border-0 rounded cursor-pointer"
              aria-label="Custom accent color"
            />
            <button
              onClick={() => setAccentColorHex(DEFAULT_ACCENT_COLOR)}
              className="text-[11px] text-text-tertiary hover:text-text-secondary px-2"
            >
              Reset
            </button>
          </div>
        </SettingRow>
        <SettingRow label="UI font scale" description={`${uiFontScale.toFixed(2)}x - affects body text only.`}>
          <input
            type="range"
            min="0.85"
            max="1.25"
            step="0.05"
            value={uiFontScale}
            onChange={(e) => setUiFontScale(parseFloat(e.target.value))}
            className="w-40 accent-accent-primary"
          />
        </SettingRow>
      </PageSection>

      <PageSection title="Accessibility">
        <SettingRow label="Reduce motion" description="Disables tab-pulse, shimmer, and panel transitions.">
          <Toggle value={uiReduceMotion} onChange={setUiReduceMotion} label="Reduce motion" />
        </SettingRow>
      </PageSection>

      <PageSection title="Interface">
        <SettingRow label="Status bar" description="Show the bottom status bar (terminal counts, model, version).">
          <Toggle value={showStatusBar} onChange={setShowStatusBar} label="Status bar" />
        </SettingRow>
        <SettingRow label="Tab activity indicators" description="Show the busy dot and working shimmer on tabs.">
          <Toggle value={showTabActivity} onChange={setShowTabActivity} label="Tab activity indicators" />
        </SettingRow>
        <SettingRow label="Context window meter" description="Show how full each session's context window is, in the session strip and on sidebar cards.">
          <Toggle value={contextMeterEnabled} onChange={setContextMeterEnabled} label="Context window meter" />
        </SettingRow>
        {contextMeterEnabled && (
          <SettingRow
            label="Claude context window"
            description="Auto detects a 1M window from a [1m] model alias or from usage over 200k, and otherwise shows tokens without a percentage. Pick a size if you know your plan's window."
          >
            <Segmented
              value={claudeContextWindow}
              onChange={setClaudeContextWindow}
              options={[
                { value: 'auto', label: 'Auto' },
                { value: '200k', label: '200k' },
                { value: '1m',   label: '1M' },
              ]}
            />
          </SettingRow>
        )}
        <SettingRow label="Usage limits" description="Show how much of your Codex quota is left in the status bar, and list Codex and Claude sessions that stopped at a limit.">
          <Toggle value={usageLimitsEnabled} onChange={setUsageLimitsEnabled} label="Usage limits" />
        </SettingRow>
        {usageLimitsEnabled && (
          <SettingRow
            label="Claude quota"
            description="Also show how much of your Claude quota is left. Agentrium reads it from Claude's status line and then runs your own status line as usual. Applies to new sessions. Needs a Claude subscription, and Git Bash on Windows."
          >
            <Toggle value={claudeQuotaEnabled} onChange={setClaudeQuotaEnabled} label="Claude quota" />
          </SettingRow>
        )}
        <SettingRow label="Compact title bar" description="Hide the centered product name to free up the drag area.">
          <Toggle value={compactTitleBar} onChange={setCompactTitleBar} label="Compact title bar" />
        </SettingRow>
      </PageSection>
    </div>
  );
}
