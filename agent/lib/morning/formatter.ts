import { chunkWhatsAppMessage, formatForWhatsApp } from '../whatsapp/bridge.ts';
import type { CrossSkillConflict, FarmBriefing } from './types.ts';

export function formatMorningBriefing(options: {
  dateIst: string;
  farms: FarmBriefing[];
  conflicts: CrossSkillConflict[];
  followUpQuestion: string | null;
}): { formattedText: string; chunks: string[] } {
  const lines: string[] = [];
  lines.push(`*Farmer Morning Briefing (${options.dateIst})*`);

  if (options.farms.length === 0) {
    lines.push(
      'No saved farms found yet. Share your village/district and crop details to set up your daily briefing.',
    );
    const text = formatForWhatsApp(lines.join('\n\n'));
    return { formattedText: text, chunks: chunkWhatsAppMessage(text) };
  }

  const urgent = options.conflicts.filter(
    (c) => c.severity === 'critical' || c.severity === 'warning',
  );
  if (urgent.length > 0) {
    lines.push('*Urgent Alerts*');
    for (const alert of urgent) {
      lines.push(`- ${alert.message}`);
    }
  }

  for (const farm of options.farms) {
    lines.push(`*Farm: ${farm.label}*`);
    if (!farm.locationConfirmed) {
      lines.push(
        '- Location is not yet confirmed; weather-based irrigation, harvest, and spray advice are paused until confirmed.',
      );
    } else if (farm.weatherStatus === 'unavailable') {
      lines.push(
        `- Local weather is currently unavailable (${farm.weatherErrorCode ?? 'provider_error'}); weather-dependent advice is paused.`,
      );
    } else {
      lines.push(`- Weather quality: ${farm.weatherStatus} (${farm.weatherFreshness}).`);
    }

    for (const plot of farm.plots) {
      const parts: string[] = [`*${plot.cropRaw}*:`];
      if (plot.harvest) {
        parts.push(`Harvest: ${plot.harvest.outcome}`);
      }
      if (plot.irrigation) {
        parts.push(`Irrigation: ${plot.irrigation.outcome}`);
      }
      if (plot.sprayResult) {
        parts.push(`Spray: ${plot.sprayResult.outcome}`);
      } else if (plot.spray?.sprayStatus) {
        parts.push(`Spray: ${plot.spray.sprayStatus}`);
      }
      if (plot.mandi) {
        if (plot.mandi.status === 'available' && plot.mandi.modalInrPerKg !== null) {
          const tag = plot.mandi.isBenchmark ? 'benchmark' : 'local';
          const staleNote = plot.mandi.isStale ? ' (stale)' : '';
          parts.push(
            `Mandi (${tag}${staleNote}, ${plot.mandi.arrivalDate ?? 'date N/A'}): ₹${plot.mandi.modalInrPerKg}/kg`,
          );
        } else {
          parts.push(`Mandi: ${plot.mandi.note}`);
        }
      }
      lines.push(`- ${parts.join(' | ')}`);
    }
  }

  if (options.followUpQuestion) {
    lines.push(`*Next Check*: ${options.followUpQuestion}`);
  }

  const formattedText = formatForWhatsApp(lines.join('\n'));
  const chunks = chunkWhatsAppMessage(formattedText);
  return { formattedText, chunks };
}
