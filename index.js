require('dotenv').config();
const fs = require('fs');
const path = require('path');
const {
  Client, GatewayIntentBits, EmbedBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  ModalBuilder, TextInputBuilder, TextInputStyle, SlashCommandBuilder, PermissionFlagsBits,
  ChannelType, AttachmentBuilder, REST, Routes, MessageFlags, ActivityType,
} = require('discord.js');

const SERVER_NAME = 'ADAPT.VS';
const PURPLE = '#8B5CF6';

/* ---------------------------- storage ---------------------------- */
// On Railway, attach a Volume at /data and set DATA_DIR=/data so settings survive redeploys.
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'config.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

let db = {};
try { db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { db = {}; }
const save = () => fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2));

function getGuild(id) {
  if (!db[id]) {
    db[id] = {
      counter: 0,
      staffRoleId: null,
      categoryId: null,
      logChannelId: null,
      panel: {
        title: `🎫 ${SERVER_NAME} Support`,
        description:
          `Need help, want to report something, or have a question?\n\n` +
          `Click the button below to open a private ticket and our staff will be with you shortly.\n\n` +
          `**Please don't open tickets just to troll or spam.**`,
        color: PURPLE,
        buttonLabel: '🎫 Create Ticket',
        footer: `${SERVER_NAME} • Support`,
        image: null,
        thumbnail: null,
      },
    };
    save();
  }
  return db[id];
}

/* ---------------------------- helpers ---------------------------- */
const isTicket = (ch) => ch?.type === ChannelType.GuildText && ch.topic?.startsWith('ticket:');
const ownerId = (ch) => ch.topic.split(':')[1];
const validColor = (c) => /^#?[0-9a-f]{6}$/i.test(c);
const normColor = (c) => (c.startsWith('#') ? c : `#${c}`);
const validUrl = (u) => /^https?:\/\/\S+$/i.test(u);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ephemeral = (content) => ({ content, flags: MessageFlags.Ephemeral });

function isStaff(member, g) {
  return (
    member.permissions.has(PermissionFlagsBits.ManageChannels) ||
    (g.staffRoleId && member.roles.cache.has(g.staffRoleId))
  );
}

function panelEmbed(g) {
  const p = g.panel;
  const e = new EmbedBuilder().setTitle(p.title).setDescription(p.description).setColor(p.color);
  if (p.footer) e.setFooter({ text: p.footer });
  if (p.image) e.setImage(p.image);
  if (p.thumbnail) e.setThumbnail(p.thumbnail);
  return e;
}

const panelButton = (g) =>
  new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('ticket_open').setLabel(g.panel.buttonLabel).setStyle(ButtonStyle.Primary),
  );

async function buildTranscript(channel) {
  const all = [];
  let before;
  while (true) {
    const batch = await channel.messages.fetch({ limit: 100, before });
    if (!batch.size) break;
    all.push(...batch.values());
    before = batch.last().id;
    if (batch.size < 100) break;
  }
  all.reverse();
  const lines = all.map((m) => {
    const files = m.attachments.size ? ' ' + [...m.attachments.values()].map((a) => a.url).join(' ') : '';
    const embed = !m.content && m.embeds.length ? '[embed]' : '';
    return `[${m.createdAt.toISOString()}] ${m.author.tag}: ${m.content}${embed}${files}`;
  });
  return Buffer.from(lines.join('\n') || 'No messages.', 'utf8');
}

async function closeTicket(channel, closer, reason = 'No reason provided') {
  const g = getGuild(channel.guild.id);
  try {
    const log = g.logChannelId ? await channel.guild.channels.fetch(g.logChannelId).catch(() => null) : null;
    if (log) {
      const buf = await buildTranscript(channel);
      const embed = new EmbedBuilder()
        .setColor(PURPLE)
        .setTitle('🔒 Ticket Closed')
        .addFields(
          { name: 'Ticket', value: channel.name, inline: true },
          { name: 'Opened by', value: `<@${ownerId(channel)}>`, inline: true },
          { name: 'Closed by', value: `<@${closer.id}>`, inline: true },
          { name: 'Reason', value: reason.slice(0, 1000) },
        )
        .setTimestamp();
      await log.send({ embeds: [embed], files: [new AttachmentBuilder(buf, { name: `${channel.name}.txt` })] });
    }
  } catch (err) {
    console.error('Transcript/log failed:', err);
  }
  await channel.delete(`Closed by ${closer.tag}: ${reason}`.slice(0, 500));
}

/* --------------------------- tickets ---------------------------- */
async function createTicket(i) {
  const { guild, user } = i;
  const g = getGuild(guild.id);
  await i.deferReply({ flags: MessageFlags.Ephemeral });

  await guild.channels.fetch();
  const existing = guild.channels.cache.find((c) => isTicket(c) && c.topic === `ticket:${user.id}`);
  if (existing) return i.editReply(`You already have an open ticket: ${existing}`);

  // find or create the category
  let category = g.categoryId ? guild.channels.cache.get(g.categoryId) : null;
  if (!category) {
    category = await guild.channels.create({ name: `${SERVER_NAME} Tickets`, type: ChannelType.GuildCategory });
    g.categoryId = category.id;
    save();
  }

  g.counter += 1;
  save();
  const name = `ticket-${String(g.counter).padStart(4, '0')}`;

  const allow = [
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.ReadMessageHistory,
    PermissionFlagsBits.AttachFiles,
    PermissionFlagsBits.EmbedLinks,
  ];
  const overwrites = [
    { id: guild.roles.everyone.id, deny: [PermissionFlagsBits.ViewChannel] },
    { id: user.id, allow },
    { id: guild.members.me.id, allow: [...allow, PermissionFlagsBits.ManageChannels] },
  ];
  if (g.staffRoleId) overwrites.push({ id: g.staffRoleId, allow });

  const channel = await guild.channels.create({
    name,
    type: ChannelType.GuildText,
    parent: category.id,
    topic: `ticket:${user.id}`,
    permissionOverwrites: overwrites,
  });

  const embed = new EmbedBuilder()
    .setColor(g.panel.color)
    .setTitle(`🎫 Ticket ${name}`)
    .setDescription(
      `Welcome ${user}! Please describe your issue and a staff member will help you soon.\n\n` +
      `Press **Close Ticket** when you're done.`,
    )
    .setFooter({ text: `${SERVER_NAME} • Support` })
    .setTimestamp();

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('ticket_close').setLabel('🔒 Close Ticket').setStyle(ButtonStyle.Danger),
  );

  await channel.send({
    content: `${user}${g.staffRoleId ? ` <@&${g.staffRoleId}>` : ''}`,
    embeds: [embed],
    components: [row],
  });
  await i.editReply(`Your ticket is ready: ${channel}`);
}

/* --------------------------- commands --------------------------- */
const commands = [
  new SlashCommandBuilder()
    .setName('panel')
    .setDescription('Manage the ticket panel')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setDMPermission(false)
    .addSubcommand((s) => s.setName('setup').setDescription('Customize the panel title, text, color, button and footer'))
    .addSubcommand((s) =>
      s.setName('image').setDescription('Set the panel image / thumbnail')
        .addStringOption((o) => o.setName('image').setDescription('Big image URL (or "none" to remove)'))
        .addStringOption((o) => o.setName('thumbnail').setDescription('Small corner image URL (or "none" to remove)')),
    )
    .addSubcommand((s) => s.setName('preview').setDescription('Preview the panel (only you can see it)'))
    .addSubcommand((s) =>
      s.setName('send').setDescription('Post the ticket panel in a channel')
        .addChannelOption((o) =>
          o.setName('channel').setDescription('Where to post it (default: here)').addChannelTypes(ChannelType.GuildText)),
    ),

  new SlashCommandBuilder()
    .setName('config')
    .setDescription('Set the staff role, ticket category and log channel')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .setDMPermission(false)
    .addRoleOption((o) => o.setName('staff_role').setDescription('Role that can see and manage tickets'))
    .addChannelOption((o) =>
      o.setName('category').setDescription('Category tickets are created in').addChannelTypes(ChannelType.GuildCategory))
    .addChannelOption((o) =>
      o.setName('log_channel').setDescription('Where transcripts get sent').addChannelTypes(ChannelType.GuildText)),

  new SlashCommandBuilder()
    .setName('closeall')
    .setDescription('Close ALL open tickets')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageChannels)
    .setDMPermission(false),

  new SlashCommandBuilder()
    .setName('close')
    .setDescription('Close the current ticket')
    .setDMPermission(false)
    .addStringOption((o) => o.setName('reason').setDescription('Why are you closing it?')),

  new SlashCommandBuilder()
    .setName('add')
    .setDescription('Add a user to this ticket')
    .setDMPermission(false)
    .addUserOption((o) => o.setName('user').setDescription('User to add').setRequired(true)),

  new SlashCommandBuilder()
    .setName('remove')
    .setDescription('Remove a user from this ticket')
    .setDMPermission(false)
    .addUserOption((o) => o.setName('user').setDescription('User to remove').setRequired(true)),
].map((c) => c.toJSON());

async function handleCommand(i) {
  const g = getGuild(i.guild.id);

  if (i.commandName === 'panel') {
    const sub = i.options.getSubcommand();

    if (sub === 'setup') {
      const p = g.panel;
      const input = (id, label, style, value, max, required = true) =>
        new ActionRowBuilder().addComponents(
          new TextInputBuilder().setCustomId(id).setLabel(label).setStyle(style)
            .setValue(value || '').setMaxLength(max).setRequired(required),
        );
      const modal = new ModalBuilder()
        .setCustomId('panel_modal')
        .setTitle('Customize Ticket Panel')
        .addComponents(
          input('title', 'Title', TextInputStyle.Short, p.title, 256),
          input('description', 'Description', TextInputStyle.Paragraph, p.description, 3000),
          input('button', 'Button text (emojis work)', TextInputStyle.Short, p.buttonLabel, 80),
          input('color', 'Embed color (hex, e.g. #8B5CF6)', TextInputStyle.Short, p.color, 7),
          input('footer', 'Footer (optional)', TextInputStyle.Short, p.footer, 200, false),
        );
      return i.showModal(modal);
    }

    if (sub === 'image') {
      const image = i.options.getString('image');
      const thumb = i.options.getString('thumbnail');
      if (!image && !thumb) return i.reply(ephemeral('Give me an `image` and/or a `thumbnail` URL.'));
      for (const [key, val] of [['image', image], ['thumbnail', thumb]]) {
        if (val === null) continue;
        if (val.toLowerCase() === 'none') g.panel[key] = null;
        else if (validUrl(val)) g.panel[key] = val;
        else return i.reply(ephemeral(`\`${key}\` must be a link starting with http(s)://`));
      }
      save();
      return i.reply({ ...ephemeral('Updated! Preview:'), embeds: [panelEmbed(g)], components: [panelButton(g)] });
    }

    if (sub === 'preview') {
      return i.reply({ flags: MessageFlags.Ephemeral, embeds: [panelEmbed(g)], components: [panelButton(g)] });
    }

    if (sub === 'send') {
      const channel = i.options.getChannel('channel') || i.channel;
      await channel.send({ embeds: [panelEmbed(g)], components: [panelButton(g)] });
      return i.reply(ephemeral(`Panel sent in ${channel}.`));
    }
  }

  if (i.commandName === 'config') {
    const role = i.options.getRole('staff_role');
    const cat = i.options.getChannel('category');
    const log = i.options.getChannel('log_channel');
    if (role) g.staffRoleId = role.id;
    if (cat) g.categoryId = cat.id;
    if (log) g.logChannelId = log.id;
    save();
    const embed = new EmbedBuilder()
      .setColor(PURPLE)
      .setTitle('⚙️ Ticket Settings')
      .addFields(
        { name: 'Staff role', value: g.staffRoleId ? `<@&${g.staffRoleId}>` : 'Not set', inline: true },
        { name: 'Category', value: g.categoryId ? `<#${g.categoryId}>` : 'Auto-created', inline: true },
        { name: 'Log channel', value: g.logChannelId ? `<#${g.logChannelId}>` : 'Not set', inline: true },
      );
    return i.reply({ flags: MessageFlags.Ephemeral, embeds: [embed] });
  }

  if (i.commandName === 'closeall') {
    if (!isStaff(i.member, g)) return i.reply(ephemeral('Staff only.'));
    await i.guild.channels.fetch();
    const count = i.guild.channels.cache.filter(isTicket).size;
    if (!count) return i.reply(ephemeral('There are no open tickets.'));
    const embed = new EmbedBuilder()
      .setColor('#ED4245')
      .setTitle('⚠️ Close ALL tickets?')
      .setDescription(`This will close **${count}** open ticket(s)${g.logChannelId ? ' and save transcripts to the log channel' : ''}. This can't be undone.`);
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('closeall_confirm').setLabel('Yes, close all').setStyle(ButtonStyle.Danger),
      new ButtonBuilder().setCustomId('closeall_cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary),
    );
    return i.reply({ flags: MessageFlags.Ephemeral, embeds: [embed], components: [row] });
  }

  if (i.commandName === 'close') {
    if (!isTicket(i.channel)) return i.reply(ephemeral('This isn\'t a ticket channel.'));
    if (!isStaff(i.member, g) && ownerId(i.channel) !== i.user.id) return i.reply(ephemeral('You can\'t close this ticket.'));
    const reason = i.options.getString('reason') || 'No reason provided';
    await i.reply('🔒 Closing this ticket in 5 seconds...');
    await sleep(5000);
    return closeTicket(i.channel, i.user, reason);
  }

  if (i.commandName === 'add' || i.commandName === 'remove') {
    if (!isTicket(i.channel)) return i.reply(ephemeral('This isn\'t a ticket channel.'));
    if (!isStaff(i.member, g)) return i.reply(ephemeral('Staff only.'));
    const user = i.options.getUser('user');
    if (i.commandName === 'add') {
      await i.channel.permissionOverwrites.edit(user.id, {
        ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true,
      });
      return i.reply(`✅ Added ${user} to the ticket.`);
    }
    if (user.id === ownerId(i.channel)) return i.reply(ephemeral('You can\'t remove the ticket owner.'));
    await i.channel.permissionOverwrites.delete(user.id);
    return i.reply(`✅ Removed ${user} from the ticket.`);
  }
}

async function handleButton(i) {
  const g = getGuild(i.guild.id);

  if (i.customId === 'ticket_open') return createTicket(i);

  if (i.customId === 'ticket_close') {
    if (!isTicket(i.channel)) return i.reply(ephemeral('This isn\'t a ticket channel.'));
    if (!isStaff(i.member, g) && ownerId(i.channel) !== i.user.id) return i.reply(ephemeral('You can\'t close this ticket.'));
    await i.reply('🔒 Closing this ticket in 5 seconds...');
    await sleep(5000);
    return closeTicket(i.channel, i.user, 'Closed with button');
  }

  if (i.customId === 'closeall_cancel') {
    return i.update({ content: 'Cancelled.', embeds: [], components: [] });
  }

  if (i.customId === 'closeall_confirm') {
    if (!isStaff(i.member, g)) return i.reply(ephemeral('Staff only.'));
    await i.update({ content: '⏳ Closing all tickets...', embeds: [], components: [] });
    await i.guild.channels.fetch();
    const tickets = [...i.guild.channels.cache.filter(isTicket).values()];
    let closed = 0;
    for (const t of tickets) {
      try {
        await closeTicket(t, i.user, 'Mass close (/closeall)');
        closed++;
      } catch (err) {
        console.error(`Failed to close ${t.name}:`, err);
      }
      await sleep(1000); // stay under rate limits
    }
    return i.editReply({ content: `✅ Closed **${closed}/${tickets.length}** tickets.` }).catch(() => {});
  }
}

async function handleModal(i) {
  if (i.customId !== 'panel_modal') return;
  const g = getGuild(i.guild.id);
  const color = i.fields.getTextInputValue('color').trim();
  if (!validColor(color)) return i.reply(ephemeral('That color isn\'t valid. Use a hex code like `#8B5CF6`.'));
  g.panel.title = i.fields.getTextInputValue('title');
  g.panel.description = i.fields.getTextInputValue('description');
  g.panel.buttonLabel = i.fields.getTextInputValue('button');
  g.panel.color = normColor(color);
  g.panel.footer = i.fields.getTextInputValue('footer');
  save();
  return i.reply({
    content: '✅ Panel updated! Use `/panel send` to post it. Preview:',
    flags: MessageFlags.Ephemeral,
    embeds: [panelEmbed(g)],
    components: [panelButton(g)],
  });
}

/* ---------------------------- client ---------------------------- */
const client = new Client({
  // Message Content intent is needed for ticket transcripts (enable it in the Developer Portal).
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
});

client.once('clientReady', async () => {
  console.log(`✅ Online as ${client.user.tag}`);
  client.user.setActivity(`${SERVER_NAME} tickets`, { type: ActivityType.Watching });

  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
  try {
    if (process.env.GUILD_ID) {
      await rest.put(Routes.applicationGuildCommands(client.user.id, process.env.GUILD_ID), { body: commands });
      console.log('Slash commands registered (server only).');
    } else {
      await rest.put(Routes.applicationCommands(client.user.id), { body: commands });
      console.log('Slash commands registered (global, can take a bit to show up).');
    }
  } catch (err) {
    console.error('Failed to register commands:', err);
  }
});

client.on('interactionCreate', async (i) => {
  if (!i.guild) return;
  try {
    if (i.isChatInputCommand()) return await handleCommand(i);
    if (i.isButton()) return await handleButton(i);
    if (i.isModalSubmit()) return await handleModal(i);
  } catch (err) {
    console.error(err);
    const msg = ephemeral('Something went wrong. Make sure I have Manage Channels permission and try again.');
    if (i.deferred || i.replied) i.followUp(msg).catch(() => {});
    else i.reply(msg).catch(() => {});
  }
});

process.on('unhandledRejection', (err) => console.error('Unhandled rejection:', err));

client.login(process.env.DISCORD_TOKEN);
