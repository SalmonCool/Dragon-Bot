import { SlashCommandBuilder } from 'discord.js';
import { suggestSounds } from '../../audio/library.js';
import { session } from '../../audio/session.js';
import { ResolveError } from '../../sources/youtube.js';
import {
  buildMusicEntry,
  buildPlaylistEntries,
  isPlaylistUrl,
} from '../../sources/entries.js';
import { MAX_PLAYLIST_TRACKS } from '../../sources/spotify.js';
import { requireSession } from './shared.js';
import type { Command } from '../command.js';

export const play: Command = {
  data: new SlashCommandBuilder()
    .setName('play')
    .setDescription('Queue music from the library, a YouTube URL, or a Spotify track link.')
    .addStringOption((option) =>
      option
        .setName('track')
        .setDescription('Track name, YouTube URL, or Spotify track link')
        .setRequired(true)
        .setAutocomplete(true),
    )
    .addBooleanOption((option) =>
      option
        .setName('loop')
        .setDescription('Repeat this track until skipped (default: play once)'),
    ),

  async autocomplete(interaction) {
    const sounds = await suggestSounds('tracks', interaction.options.getFocused());
    await interaction.respond(
      sounds.map((sound) => ({ name: sound.title.slice(0, 100), value: sound.name })),
    );
  },

  async execute(interaction) {
    const input = interaction.options.getString('track', true);
    const loop = interaction.options.getBoolean('loop') ?? false;

    if (!(await requireSession(interaction, true))) return;

    try {
      if (isPlaylistUrl(input)) {
        const imported = await buildPlaylistEntries(input);
        const { added, startedFirst } = session.enqueueMany(imported.entries);
        const capped = imported.truncated
          ? ` — capped at ${MAX_PLAYLIST_TRACKS}`
          : '';

        await interaction.editReply(
          `Imported **${added}** track(s) from **${imported.label}**${capped}.` +
            (startedFirst ? ' Starting the first one now.' : ''),
        );
        return;
      }

      // Queued without downloading: the file is fetched when the entry reaches the
      // front, so /play answers immediately even for a track that is not on disk.
      const built = await buildMusicEntry(input, loop);
      const { position } = session.enqueue(built);

      const suffix = loop ? ' *(looping)*' : '';
      const pending = built.path ? '' : ' — loading';

      await interaction.editReply(
        position === 0
          ? `Playing **${built.title}**${suffix}${pending}`
          : `Queued **${built.title}**${suffix} at position ${position}`,
      );
    } catch (error) {
      const message =
        error instanceof ResolveError
          ? error.message
          : 'Something went wrong resolving that track.';
      if (!(error instanceof ResolveError)) console.error('Play failed:', error);
      await interaction.editReply(message);
    }
  },
};
