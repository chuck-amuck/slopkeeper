import { Events, MessageFlags, type Guild, type Interaction } from 'discord.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { client } from './client.ts';
import { commandMention, rememberCommands } from './commandIds.ts';
import { config } from './config.ts';
import { db } from './db.ts';
import { idSetting, isAllowed } from './settings.ts';
import { features, startOrder } from './features/all.ts';
import { timeInteraction } from './features/health.ts';
import { followProfile } from './features/profileNames.ts';
import { followPhoto } from './features/profilePhotos.ts';
import { settingPlace } from './features/setup.ts';
import { markStarted, servedGuilds } from './util.ts';
import { stopTimers } from './schedule.ts';

const commands = new Map(features.flatMap((f) => f.commands ?? []).map((c) => [c.data.name, c]));
const menus = new Map(features.flatMap((f) => f.menus ?? []).map((c) => [c.data.name, c]));
const registered = [...commands.values(), ...menus.values()].map((c) => c.data.toJSON());

/** Registers the commands in a server, or leaves it if it isn't allowed */
async function join(guild: Guild, isNew: boolean) {
  if (!isAllowed(guild.id)) {
    console.log(`Leaving ${guild.name} (${guild.id}): not in ALLOWED_GUILD_IDS`);
    return guild.leave();
  }
  await guild.members.fetch();
  // Guild-scoped commands update instantly, unlike global ones
  rememberCommands(guild.id, (await guild.commands.set(registered)).values());
  console.log(`${registered.length} commands registered in ${guild.name} (${guild.id})`);
  // Named as its profile has it, from the start
  if (isNew) await followProfile(guild);
  // With its profile's photo too, and at start-up for a change that didn't go through before
  void followPhoto(guild);
  if (idSetting(guild.id, 'announceChannel')) return;
  console.log(`${guild.name} has no announce channel yet; a server admin needs to run /setup announce-channel`);
  // Nothing gets announced until an admin picks a channel, so tell a newly joined server where it'll see it
  if (isNew) {
    await guild.systemChannel
      ?.send(
        `👋 Slopkeeper is here. A server admin needs to run ${commandMention(guild.id, 'setup announce-channel')} to finish setting up, and pick a ${settingPlace(guild.id, 'hopOnRole')} before anyone can use ${commandMention(guild.id, 'notify')}. ${commandMention(guild.id, 'setup show')} lists everything else, and ${commandMention(guild.id, 'help')} shows what the bot does.`,
      )
      .catch(() => {});
  }
}

client.once(Events.ClientReady, async (c) => {
  markStarted();
  await Promise.all(c.guilds.cache.map((guild) => join(guild, false).catch((err) => console.error('Setting up a server failed:', err))));
  // One feature failing to start leaves the rest working
  for (const feature of startOrder) await Promise.resolve(feature.setup?.(c)).catch((err) => console.error(`Starting ${feature.title ?? feature.componentPrefix ?? 'a feature'} failed:`, err));
  const count = servedGuilds(c).length;
  console.log(`Logged in as ${c.user.tag} in ${count} server${count === 1 ? '' : 's'}`);
});

client.on(Events.GuildCreate, (guild) => {
  console.log(`Added to ${guild.name} (${guild.id})`);
  void join(guild, true).catch((err) => console.error('Setting up a new server failed:', err));
});

client.on(Events.GuildDelete, (guild) => console.log(`No longer in ${guild.name} (${guild.id})`));

/** Who did what where, for the log */
function describe(i: Interaction): string {
  const where = i.guild ? `${i.guild.name} (${i.guildId})` : (i.guildId ?? 'a DM');
  let what = 'Interaction';
  if (i.isChatInputCommand() || i.isAutocomplete()) {
    what = [`/${i.commandName}`, i.options.getSubcommand(false)].filter(Boolean).join(' ');
    if (i.isAutocomplete()) what += ' autocomplete';
  } else if (i.isContextMenuCommand()) what = `App ${i.commandName}`;
  else if (i.isButton() || i.isStringSelectMenu() || i.isModalSubmit()) what = `Component ${i.customId}`;
  return `${what} by ${i.user.tag} in ${where}`;
}

client.on(Events.InteractionCreate, async (i) => {
  const handled = timeInteraction(i);
  let failed = false;
  try {
    if (i.isChatInputCommand()) await commands.get(i.commandName)?.run(i);
    else if (i.isAutocomplete()) await commands.get(i.commandName)?.autocomplete?.(i);
    else if (i.isContextMenuCommand()) await menus.get(i.commandName)?.run(i);
    else if (i.isButton() || i.isStringSelectMenu()) {
      const feature = features.find((f) => f.componentPrefix === i.customId.split(':')[0]);
      await (i.isButton() ? feature?.onButton?.(i) : feature?.onSelect?.(i));
    } else if (i.isModalSubmit()) await features.find((f) => f.componentPrefix === i.customId.split(':')[0])?.onModal?.(i);
  } catch (err) {
    failed = true;
    console.error(`${describe(i)} failed:`, err);
    if (!i.isRepliable()) return;
    const msg = { content: 'Something went wrong on the bot’s side. Try again, and if it keeps happening, tell whoever runs the bot.', flags: MessageFlags.Ephemeral } as const;
    // A public "thinking…" would turn into the error for everyone, so it goes and only whoever asked sees the error
    if (i.deferred && !i.replied && i.ephemeral === false) await i.deleteReply().catch(() => {});
    await (i.replied || i.deferred ? i.followUp(msg) : i.reply(msg)).catch(() => {});
  } finally {
    handled(failed);
  }
});

// A stray failed promise is logged rather than taking every feature down with it
process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));

/** Runs one feature's step, so one that fails doesn't stop the rest, or the database closing */
function each(what: string, step: (feature: (typeof features)[number]) => void) {
  for (const feature of features) {
    try {
      step(feature);
    } catch (err) {
      console.error(`${what} failed:`, err);
    }
  }
}

let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    // A second signal is someone insisting: it exits now, rather than saving again after shutdown emptied what's playing
    if (stopping) process.exit(1);
    stopping = true;
    // Nothing new starts while it's exiting
    stopTimers();
    each('Saving for the restart', (feature) => feature.saveForRestart?.());
    each('Shutting down', (feature) => feature.shutdown?.());
    try {
      // Leaving voice is queued on the gateway connection, so it needs a moment before that closes
      await sleep(250);
      await client.destroy();
    } catch (err) {
      console.error('Closing the Discord connection failed:', err);
    }
    db.close();
    process.exit(0);
  });
}

await client.login(config.token);
