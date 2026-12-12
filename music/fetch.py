# Finds a song on YouTube Music, YouTube or SoundCloud and downloads its audio, or reads what a pasted link is.
# Reads one JSON request on stdin and writes one JSON answer on stdout:
#   {"title", "artist", "durationMs", "album", "dir"}
#                                             a song from Spotify, matched by name, artist, album (if known) and length, then downloaded
#   {"title", "artist", "durationMs", "album", "match": true}
#                                             where such a song would come from, without downloading it, or `missing`
#   {"url", "dir"}                           a YouTube or SoundCloud link, downloaded
#   {"url", "info": true, "count", "shuffle"} what a link is, without downloading it: a song, or up to `count` songs of a YouTube
#                                             playlist or SoundCloud set, picked at random with `shuffle`
#   {"similar"}                               songs like a YouTube video, from YouTube Music's mix for it
#   {"url", "clip": true, "dir"}              a video or track to cut a soundboard sound from, downloaded with its picture
import functools
import itertools
import json
import os
import random
import re
import sys
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import quote, urlparse

# A match can be this many seconds longer or shorter than Spotify says
SLACK = 5
# Longer than this is a mix or an album, not a song, so a search or a match passes it over
LONGEST = 20 * 60
# A link someone gives, or a video in a playlist they give, can be longer, as a whole album uploaded as one video is
LONGEST_LINK = 60 * 60
# How many of YouTube Music's page results that aren't another version are opened for their length, as it lists the
# official recording first
LOOKED_UP = 2
# How many of its API's results are weighed, since those come with their artist, album and length
WEIGHED = 5
# With the artist and the name both right, an album version can run this much longer or shorter than Spotify's
LOOSE_SLACK = 10
LOOSE_SHARE = 0.06
# How long its API may take to answer before the song is found from its page instead
MUSIC_API_WAIT_S = 5
# yt-dlp's errors for a video no client can get, which aren't asked again with the usual clients
GONE = re.compile(r'video unavailable|private video|has been removed|account .* terminated|not available in your country', re.I)
OTHER_VERSIONS = re.compile(r'\b(live|en vivo|cover|karaoke|instrumental|remix|sped up|slowed|8d|reverb|demo|session|acoustic|acústico)\b', re.I)
LINK = re.compile(r'^https?://((www|m|music)\.)?(youtube\.com|youtu\.be|soundcloud\.com)/', re.I)
VIDEO = re.compile(r'^https://(?:(?:www|m|music)\.)?(?:youtube\.com/watch\?(?:.*&)?v=|youtu\.be/)(?P<video>[\w-]{11})')
# How much of a mix is read. Its first songs are the closest, and reading more takes no longer
MIX_LENGTH = 40
# The most songs read from a playlist: enough for shuffle to pick from, and YouTube lists 500 in about 2 seconds
PLAYLIST_READ = 500
# SoundCloud lists a set's tracks without their names or lengths, so each is read, about 0.7 s apiece, this many at once.
# Only this many of them are read, shuffled or not, since shuffle can pick before reading
SOUNDCLOUD_AT_ONCE = 8
SOUNDCLOUD_READ = 100
# Where a soundboard sound can come from, including any subdomain, like m.youtube.com or vm.tiktok.com
CLIP_HOSTS = ('youtube.com', 'youtu.be', 'soundcloud.com', 'tiktok.com', 'instagram.com')
# The editor shows the video, so it's downloaded small, and only in a format that has the sound in it too, as there's no ffmpeg
# here to join a separate picture and sound. Without one, it's the sound alone, as from SoundCloud
CLIP_FORMAT = 'b[height<=?480]/b/ba'
CLIP_MAX_BYTES = 200 * 1024 * 1024
# YouTube's Vision Pro client gives the same audio as the others without first holding it back for as long as a pre-roll ad
# would play, which yt-dlp waits out, often 5 seconds or more. If it fails, as when YouTube changes it, yt-dlp's usual
# clients are asked
QUICK_CLIENT = {'youtube': {'player_client': ['visionos']}}
# A search result's title must hold every word of the song's own name, apart from these
SMALL_WORDS = {'the', 'a', 'an', 'and', 'of'}
# How Spotify says which recording it is, after the name: " - Remastered 2011", " - Radio Edit", " - From "Film"", " - Live at…"
VERSION_ENDING = re.compile(r'\s+-\s+.*\b(remaster(ed)?|edit|version|live|mix|mono|stereo|from|single|bonus|demo|acoustic|instrumental|recorded|deluxe|anniversary|\d{4})\b.*$', re.I)
# How many of a song's possible uploads are tried, when one is locked
MOST_TRIED = 3
# yt-dlp's error for a track that's locked, as some on SoundCloud are, which can't be downloaded at all
DRM = re.compile(r'DRM protected', re.I)
# What a video's title says besides the song, like (Official Video) or [4K Remaster]
EXTRAS = re.compile(r'\s*[(\[][^)\]]*\b(official|video|audio|lyrics?|visuali[sz]er|remaster(ed)?|hd|4k|mv)\b[^)\]]*[)\]]', re.I)


def other_version(found, wanted):
    """Whether a result is a live, remixed or otherwise different version that the song asked for isn't"""
    return any(word.lower() not in wanted.lower() for word in OTHER_VERSIONS.findall(found or ''))


def close_enough(seconds, wanted_ms):
    return bool(seconds) and abs(seconds - wanted_ms / 1000) <= SLACK


def words_in(text):
    """A title's words, lower-cased, without accents or apostrophes, so Café and Cafe, Don't and Dont are the same"""
    plain = unicodedata.normalize('NFKD', text.replace('&', ' and '))
    plain = ''.join(c for c in plain if not unicodedata.combining(c))
    return re.findall(r'[^\W_]+', re.sub(r"['’`]", '', plain.lower()))


def name_words(title):
    """The words of a song's own name: not what's in brackets, after feat. or in Spotify's " - Remastered 2011" kind of
    ending, and not the small words"""
    plain = re.sub(r'[(\[][^)\]]*[)\]]', ' ', title)
    plain = VERSION_ENDING.sub(' ', plain)
    plain = re.sub(r'\s(feat|ft)\b.*$', ' ', plain, flags=re.I)
    # A title that's all brackets, like (Intro), keeps them
    words = words_in(plain) or words_in(title)
    return [w for w in words if w not in SMALL_WORDS] or words


def names_song(found, wanted):
    """Whether a search result's title names the song, as a search finds anything of the right length otherwise"""
    words = name_words(wanted)
    # A name in another script can't be told from a romanised upload's, so only its length counts for it, as before
    if re.search(r'[^\W\d_a-z]', ''.join(words)):
        return True
    has = set(words_in(found or ''))
    left_out = sum(word not in has for word in words)
    # A long name may be spelled a little differently, so it can be a word short
    return left_out == 0 or (left_out == 1 and len(words) >= 4)


def fitting(entries, song):
    """The search results of the right length that name the song and aren't another version, the artist's own uploads
    (their channel, or its "- Topic" one) first"""
    passed = [
        e
        for e in entries
        if close_enough(e.get('duration'), song['durationMs']) and names_song(e.get('title'), song['title']) and not other_version(e.get('title'), song['title'])
    ]
    # Sorting keeps the order within each
    return sorted(passed, key=lambda e: not by_artist([e.get('channel'), e.get('uploader')], song))


def pick_listed(entries, song):
    """The first search result of the right length that names the song and isn't another version"""
    return next(iter(fitting(entries, song)), None)


def ydl(extra=None):
    import yt_dlp

    return yt_dlp.YoutubeDL({'quiet': True, 'no_warnings': True, 'noprogress': True, **(extra or {})})


def listed(url, count=5):
    with ydl({'extract_flat': 'in_playlist', 'playlistend': count}) as y:
        info = y.extract_info(url, download=False)
    return [e for e in (info.get('entries') or []) if e]


def connect():
    # Only here, so the tests can answer without ytmusicapi installed
    import requests
    from ytmusicapi import YTMusic

    session = requests.Session()
    session.request = functools.partial(session.request, timeout=MUSIC_API_WAIT_S)
    return YTMusic(requests_session=session)


def music_songs(words):
    """YouTube Music's songs for some words, with their lengths, from its API, or None when it can't be asked"""
    try:
        return connect().search(words, filter='songs', limit=5) or []
    except Exception:
        return None


def by_artist(names, song):
    """Whether any of a result's artist names is one of the song's, whole, as Daft Punk, DaftPunkVEVO and "Daft Punk -
    Topic" are. The bot joins a song's artists with commas, so each is tried, and so is all of it, for a name like
    "Tyler, The Creator"; never part of a name, as a tribute band or a lyrics channel has the artist's name in it"""
    wanted = {plain_name(a) for a in [song['artist'], *song['artist'].split(',')]} - {''}
    return any(plain_name(name or '') in wanted for name in names)


def weigh(e, song, rank):
    """How well one of YouTube Music's songs fits a Spotify song, or None when it doesn't: by artist, name, album and length"""
    seconds = e.get('duration_seconds')
    if not e.get('videoId') or not e.get('title') or not seconds or other_version(e['title'], song['title']):
        return None
    artist = by_artist([a.get('name') for a in e.get('artists') or []], song)
    name = names_song(e['title'], song['title'])
    album = bool(song.get('album')) and names_song((e.get('album') or {}).get('name'), song['album'])
    off = abs(seconds - song['durationMs'] / 1000)
    loose = max(LOOSE_SLACK, LOOSE_SHARE * song['durationMs'] / 1000)
    # A title in another script can't be checked against a name in Latin letters (Japanese songs are often listed both
    # ways), so the artist at the right length is taken for it
    if not name and artist and off <= SLACK and re.search(r'[^\W\d_a-z]', ''.join(words_in(e['title']))):
        return 4 - off / SLACK - 0.1 * rank
    # Otherwise the name, always: an artist's other song of the same length is still another song. With the artist too, an
    # album version's length; without, another artist's recording at the right length
    if not name or off > (loose if artist else SLACK):
        return None
    return 4 * artist + 3 * name + 2 * album - off / SLACK - 0.1 * rank


def from_music(found, song):
    """The YouTube Music song that best fits, of its first few that aren't another version"""
    weighed = [e for e in found if e.get('videoId') and e.get('title') and not other_version(e['title'], song['title'])][:WEIGHED]
    scored = [(score, e) for rank, e in enumerate(weighed) if (score := weigh(e, song, rank)) is not None]
    if not scored:
        return None
    best = max(scored, key=lambda pair: pair[0])[1]
    return f"https://music.youtube.com/watch?v={best['videoId']}"


def search_words(song):
    return f"{song['artist'].split(',')[0].strip()} {song['title']}"


def candidates(song, found=None):
    """A Spotify song's uploads, best first: YouTube Music's official audio, then YouTube, then SoundCloud. Each source is
    only searched once the ones before it are used up. `found` is YouTube Music's answer, when it was asked already"""
    artist = song['artist'].split(',')[0].strip()
    words = search_words(song)
    # Its API gives each song's length with the search, so no song's page need be opened
    if found is None:
        found = music_songs(words)
    # Without an answer from its API, from its page instead, which takes a few seconds more
    url = from_music(found, song) if found else find_listed(song, words)
    if url:
        yield 'youtube', url
    for source, query in [('youtube', f"ytsearch5:{artist} - {song['title']} audio"), ('soundcloud', f'scsearch5:{words}')]:
        # Its page rather than SoundCloud's API address, so a match kept for later is a link fetch.py takes
        for e in fitting(listed(query), song):
            yield source, e.get('webpage_url') or e.get('url')


def find(song):
    """The best upload of a Spotify song, or (None, None)"""
    return next(candidates(song), (None, None))


def locked(url):
    """Whether a SoundCloud track is locked, which reading what it is says, in under a second"""
    try:
        with ydl() as y:
            y.extract_info(url, download=False, process=False)
    except Exception as err:
        return bool(DRM.search(str(err)))
    return False


NO_MATCH = {'error': 'No match on YouTube or SoundCloud.', 'missing': True}


def match(song):
    """Where a Spotify song would come from, passing over SoundCloud's locked tracks. A song is only said to be missing
    when YouTube Music's own search answered: without it, the other searches may be YouTube holding back for a while,
    and the bot takes a missing song out of the queue"""
    found = music_songs(search_words(song))
    for source, url in itertools.islice(candidates(song, found if found is not None else []), MOST_TRIED):
        if source == 'soundcloud' and locked(url):
            continue
        return {'source': source, 'url': url}
    return NO_MATCH if found is not None else {'error': 'YouTube Music’s search didn’t answer, so this wasn’t looked for everywhere.'}


def fetch_song(song, folder):
    """A Spotify song found and downloaded. A locked upload is passed over for the next one"""
    refused = None
    for source, url in itertools.islice(candidates(song), MOST_TRIED):
        try:
            info, path = download(url, folder, LONGEST)
        except Exception as err:
            if not DRM.search(str(err)):
                raise
            refused = err
            continue
        return {'source': source, 'url': info.get('webpage_url') or url, 'title': info.get('title'), 'durationMs': round((info.get('duration') or 0) * 1000), 'file': path.rsplit('/', 1)[-1]}
    if refused:
        raise refused
    return NO_MATCH


def find_listed(song, words):
    """The song from YouTube Music's page, as yt-dlp lists it, when its API can't be asked or answers nothing"""
    # It lists the official recording first, but without lengths, so the first few that aren't another version are looked up
    looked = 0
    for e in listed(f'https://music.youtube.com/search?q={quote(words)}#songs'):
        if not e.get('title') or '/watch' not in (e.get('url') or '') or other_version(e['title'], song['title']):
            continue
        looked += 1
        if looked > LOOKED_UP:
            break
        with ydl() as y:
            info = y.extract_info(e['url'], download=False, process=False)
        if close_enough(info.get('duration'), song['durationMs']):
            return e['url']
    return None


class TooLong(ValueError):
    pass


def download(url, folder, longest=LONGEST_LINK):
    def short_enough(info, *, incomplete):
        if (info.get('duration') or 0) > longest:
            return f'it’s over {longest // 60} minutes long'
        return None

    def fetch(extra):
        with ydl({'format': 'bestaudio/best', 'outtmpl': f'{folder}/%(extractor)s-%(id)s.%(ext)s', 'match_filter': short_enough, 'noplaylist': True, **extra}) as y:
            info = y.extract_info(url, download=True)
            if not info or not info.get('requested_downloads'):
                raise TooLong(f'It’s over {longest // 60} minutes long.')
            return info, info['requested_downloads'][0]['filepath']

    if VIDEO.match(url):
        try:
            return fetch({'extractor_args': QUICK_CLIENT})
        except TooLong:
            raise
        except Exception as err:
            if GONE.search(str(err)):
                raise
            # Started over rather than carrying on from what the quick client left, which may be another file
            return fetch({'continuedl': False})
    return fetch({})


# The most chapters kept for a video, which is more than an album has
MOST_CHAPTERS = 100


def chapters_of(info):
    """A whole album's songs, from the video's chapters: each one's name and where it starts, or None for fewer than two"""
    chapters = [
        {'title': str(c.get('title') or '').strip()[:200] or f'Part {n + 1}', 'startMs': round((c.get('start_time') or 0) * 1000)}
        for n, c in enumerate((info.get('chapters') or [])[:MOST_CHAPTERS])
        if isinstance(c, dict)
    ]
    return chapters if len(chapters) >= 2 else None


def about(info, url):
    """What a link is, for the queue"""
    thumbnails = [t for t in info.get('thumbnails') or [] if t.get('url', '').startswith('https://')]
    return {
        'url': info.get('webpage_url') or url,
        'title': info.get('track') or info.get('title') or 'Untitled',
        'artist': info.get('artist') or info.get('uploader') or info.get('channel') or '',
        'durationMs': round((info.get('duration') or 0) * 1000),
        'cover': thumbnails[-1]['url'] if thumbnails else None,
        'chapters': chapters_of(info),
    }


def plain_name(name):
    return re.sub(r'\W|official|vevo|topic|music', '', name.lower())


def same_name(a, b):
    """Whether two names are the same artist, as Linkin Park and LinkinParkOfficial are"""
    return bool(plain_name(a)) and plain_name(a) == plain_name(b)


def song_from(entry):
    """A song in a mix as the queue shows it: "Artist - Title (Official Video)" read as the artist and the title"""
    title = EXTRAS.sub('', entry.get('title') or '').strip()
    channel = re.sub(r'\s*(- Topic|VEVO)$', '', entry.get('channel') or entry.get('uploader') or '').strip()
    parts = re.split(r'\s+[-–—]\s+', title, maxsplit=1)
    if len(parts) == 2 and all(parts):
        artist, title = parts
        # Some put the song first, as "Title - Artist"
        if same_name(title, channel) and not same_name(artist, channel):
            artist, title = title, artist
    else:
        artist = channel
    return {
        'url': f"https://www.youtube.com/watch?v={entry['id']}",
        'title': title or entry.get('title') or 'Untitled',
        'artist': artist,
        'durationMs': round(entry['duration'] * 1000),
        'cover': f"https://i.ytimg.com/vi/{entry['id']}/hqdefault.jpg",
    }


def similar(url):
    """
    Songs like a YouTube video, from YouTube Music's mix for it, or YouTube's own when that has too few. Leaves out the video itself
    and live versions, covers and remixes
    """
    found = VIDEO.match(url)
    if not found:
        return {'error': 'Only a YouTube video has similar songs.', 'missing': True}
    video = found.group('video')
    songs, problem = [], None
    for mix in (f'https://music.youtube.com/watch?v={video}&list=RDAMVM{video}', f'https://www.youtube.com/watch?v={video}&list=RD{video}'):
        try:
            entries = listed(mix, MIX_LENGTH)
        except Exception as err:
            problem = err
            continue
        seed = next((e.get('title') or '' for e in entries if e.get('id') == video), '')
        these = [song_from(e) for e in entries if e.get('id') and e['id'] != video and e.get('duration') and not other_version(e.get('title'), seed)]
        if len(these) > len(songs):
            songs = these
        if len(songs) >= 2:
            break
    if not songs and problem:
        raise problem
    return {'songs': songs}


def youtube_playlist(url):
    """Whether a link is to a YouTube or YouTube Music playlist itself, not to a video in one or to a channel"""
    parts = urlparse(url)
    return (parts.hostname or '').lower().endswith('youtube.com') and parts.path.rstrip('/') == '/playlist' and 'list=' in parts.query


def playlist(url, count):
    """Up to `count` songs from a YouTube playlist, in its order, leaving out private, deleted, live and over-long videos"""
    count = min(max(int(count), 1), PLAYLIST_READ)
    with ydl({'extract_flat': 'in_playlist', 'playlistend': count}) as y:
        info = y.extract_info(url, download=False)
    entries = [e for e in info.get('entries') or [] if e]
    songs = [song_from(e) for e in entries if e.get('id') and e.get('duration') and e['duration'] <= LONGEST_LINK]
    return {
        'playlist': True,
        'title': info.get('title') or 'A YouTube playlist',
        'artist': info.get('uploader') or info.get('channel') or '',
        'songs': songs,
        'skipped': len(entries) - len(songs),
        'more': len(entries) >= count,
    }


def soundcloud_set(url):
    """Whether a link is to a SoundCloud playlist or album, which SoundCloud calls a set"""
    parts = urlparse(url)
    host = (parts.hostname or '').lower()
    return (host == 'soundcloud.com' or host.endswith('.soundcloud.com')) and '/sets/' in parts.path


class Silent:
    """A logger for yt-dlp that keeps its errors to itself, for tracks that are expected to fail now and then"""

    def debug(self, message):
        pass

    info = warning = error = debug


def soundcloud_track(url):
    """One track of a set, or None if it can't be read, as a private, region-locked or DRM-protected one can't"""
    try:
        with ydl({'logger': Silent()}) as y:
            return y.extract_info(url, download=False, process=False)
    except Exception:
        return None


def soundcloud_playlist(url, count, shuffle):
    """Up to `count` tracks of a SoundCloud set, in its order or picked at random, leaving out any that can't be read or are too long"""
    with ydl() as y:
        info = y.extract_info(url, download=False, process=False)
    listed = [e['url'] for e in info.get('entries') or [] if e and e.get('url')]
    count = min(max(int(count), 1), SOUNDCLOUD_READ)
    chosen = random.sample(listed, min(count, len(listed))) if shuffle else listed[:count]
    with ThreadPoolExecutor(SOUNDCLOUD_AT_ONCE) as pool:
        read = list(pool.map(soundcloud_track, chosen))
    songs = [about(t, link) for t, link in zip(read, chosen) if t and t.get('duration') and t['duration'] <= LONGEST_LINK]
    return {
        'playlist': True,
        'title': info.get('title') or 'A SoundCloud playlist',
        'artist': info.get('uploader') or '',
        'songs': songs,
        'skipped': len(chosen) - len(songs),
        'more': len(listed) > len(chosen),
    }


def lookup(url, count, shuffle=False):
    """What a link is: a song, or a YouTube playlist's or SoundCloud set's songs"""
    if youtube_playlist(url):
        return playlist(url, count)
    if soundcloud_set(url):
        return soundcloud_playlist(url, count, shuffle)
    # A video in a playlist, as YouTube's Share button gives it, is that video alone
    video = VIDEO.match(url)
    if video:
        url = f"https://{'music' if '//music.' in url else 'www'}.youtube.com/watch?v={video.group('video')}"
    with ydl({'noplaylist': True}) as y:
        info = y.extract_info(url, download=False, process=False)
    if info.get('_type') == 'playlist':
        return {'error': 'That’s a channel or profile, not a playlist. Use a link to a playlist, or to one video or track.', 'missing': True}
    if (info.get('duration') or 0) > LONGEST_LINK:
        return {'error': f'That’s over {LONGEST_LINK // 60} minutes long.', 'missing': True}
    return about(info, url)


def clip_link(url):
    """Whether a link is from somewhere a soundboard sound can come from"""
    try:
        parts = urlparse(url)
    except ValueError:
        return False
    host = (parts.hostname or '').lower()
    return parts.scheme == 'https' and any(host == h or host.endswith(f'.{h}') for h in CLIP_HOSTS)


def plain_error(err):
    """yt-dlp's error for a link, without its label, colour codes and advice for the command line"""
    message = re.sub(r'\x1b\[[0-9;]*m', '', str(err)).replace('ERROR: ', '').strip()
    if re.search(r'instagram', message, re.I) and re.search(r'log(ged)?[ -]?in|cookies|empty media', message, re.I):
        return 'Instagram wouldn’t share that one without signing in. Some public Reels work, but not this one.'
    if re.search(r'IP address is blocked', message, re.I):
        return 'That site won’t share this one with the bot’s internet connection.'
    # "[TikTok] 1234: Video unavailable" is just "Video unavailable"
    return re.sub(r'^\[[^\]]+\]\s*[^:]*:\s*', '', message)[:300] or type(err).__name__


def clip(url, folder):
    """A video or track, downloaded small for the soundboard's editor. A problem with the link is an answer, not an error"""
    try:
        return download_clip(url, folder)
    except Exception as err:
        return {'error': plain_error(err), 'missing': True}


def download_clip(url, folder):
    if not clip_link(url):
        return {'error': 'Use a link to a YouTube video or Short, a TikTok, an Instagram Reel or a SoundCloud track.', 'missing': True}
    options = {
        'format': CLIP_FORMAT,
        'outtmpl': f'{folder}/%(extractor_key)s-%(id)s.%(ext)s',
        'restrictfilenames': True,
        'noplaylist': True,
        'max_filesize': CLIP_MAX_BYTES,
        # A short link only says how long it is once it's followed
        'match_filter': lambda info, *, incomplete: 'too long' if (info.get('duration') or 0) > LONGEST else None,
    }
    with ydl(options) as y:
        # Read first without downloading, so a playlist is turned down rather than every video in it downloaded
        info = y.extract_info(url, download=False, process=False)
        if info.get('_type') == 'playlist':
            return {'error': 'That’s a playlist. Use a link to one video or track.', 'missing': True}
        if (info.get('duration') or 0) > LONGEST:
            return {'error': f'That’s over {LONGEST // 60} minutes long.', 'missing': True}
        info = y.process_ie_result(info, download=True)
    downloads = (info or {}).get('requested_downloads') or []
    if not downloads:
        # The length filter is what skips one
        too_long = info is None or (info.get('duration') or 0) > LONGEST
        return {'error': f'That’s over {LONGEST // 60} minutes long.' if too_long else 'That link had nothing to download.', 'missing': True}
    got = downloads[0]
    # A video the length filter or the size limit stopped is listed, but with no file
    if not got.get('filepath') or not os.path.exists(got['filepath']):
        if (info.get('duration') or 0) > LONGEST:
            return {'error': f'That’s over {LONGEST // 60} minutes long.', 'missing': True}
        return {'error': f'That’s over {CLIP_MAX_BYTES // 1024 // 1024} MB even at 480p, so it wasn’t downloaded.', 'missing': True}
    if (got.get('acodec') or info.get('acodec')) == 'none':
        # Instagram sends some Reels without their sound to anyone who isn't signed in
        os.remove(got['filepath'])
        return {'error': 'That came without its sound, so there’s nothing to cut. Instagram does this to some Reels without a sign-in.', 'missing': True}
    return {
        **about(info, url),
        'source': info.get('extractor_key', '').lower(),
        'file': got['filepath'].rsplit('/', 1)[-1],
        'video': (got.get('vcodec') or info.get('vcodec') or 'none') != 'none',
    }


def answer(request):
    if request.get('clip'):
        return clip(request['url'], request['dir'])
    if 'similar' in request:
        return similar(request['similar'])
    if 'url' in request:
        url = request['url']
        if not LINK.match(url):
            return {'error': 'That isn’t a YouTube or SoundCloud link.', 'missing': True}
        if request.get('info'):
            return lookup(url, request.get('count') or 1, request.get('shuffle') is True)
        info, path = download(url, request['dir'])
        return {**about(info, url), 'source': info.get('extractor_key', '').lower(), 'file': path.rsplit('/', 1)[-1]}
    if request.get('match'):
        return match(request)
    return fetch_song(request, request['dir'])


if __name__ == '__main__':
    try:
        result = answer(json.load(sys.stdin))
    except Exception as err:
        # yt-dlp's errors start with its own label and colour codes
        message = re.sub(r'\x1b\[[0-9;]*m', '', str(err)).replace('ERROR: ', '').strip()
        result = {'error': message[:500] or type(err).__name__}
    print(json.dumps(result))
