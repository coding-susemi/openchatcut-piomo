import { useSyncExternalStore } from 'react';
import { editorCommandBus, type EditorCommands } from '../../editor/store';
import { planLocal } from '../../editor/commandPlan';
import { normalizeColorPipeline, projectColorPipeline } from '../../gl/colorPipeline';

type EditorBus = NonNullable<ReturnType<typeof editorCommandBus>>;
function ColorControl({ bus }: { bus: EditorBus }) {
  const { doc } = useSyncExternalStore(bus.subscribe, bus.getSnapshot, bus.getSnapshot);
  return <label>Color pipeline{' '}
    <select value={projectColorPipeline(doc)} onChange={event => {
      const command = planLocal(bus.getSnapshot(), {
        type: 'setColorPipeline', colorPipeline: normalizeColorPipeline(event.target.value),
      });
      const result = bus.applyLocal(command);
      if (result.status !== 'applied') throw Error(result.reason);
    }}>
      <option value="srgb-legacy">sRGB (legacy)</option>
      <option value="linear-f32">Linear light</option>
    </select>
  </label>;
}
export function ProjectColorSetting({ commands }: { commands: EditorCommands }) {
  const bus = editorCommandBus(commands);
  return bus && <ColorControl bus={bus} />;
}
