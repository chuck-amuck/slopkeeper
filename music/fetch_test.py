# How fetch.py finds a Spotify song on YouTube Music and downloads it, with ytmusicapi and yt-dlp stood in for
import unittest

import fetch

SONG = {'artist': 'Daft Punk, Pharrell Williams', 'title': 'Get Lucky', 'durationMs': 248000}


class FakeYTMusic:
    def __init__(self, found=None, error=None):
        self.found = found
        self.error = error
        self.asked = []

    def search(self, words, filter, limit):
        self.asked.append((words, filter))
        if self.error:
            raise self.error
        return self.found


class Find(unittest.TestCase):
    def setUp(self):
        self.listed = []
        self.saved = fetch.connect, fetch.listed, fetch.find_listed
        fetch.listed = lambda query, count=5: self.listed.append(query) or []
        fetch.find_listed = lambda song, words: self.listed.append('music page') or None

    def tearDown(self):
        fetch.connect, fetch.listed, fetch.find_listed = self.saved

    def answer(self, found=None, error=None):
        yt = FakeYTMusic(found, error)
        fetch.connect = lambda: yt
        return yt

    def test_the_first_song_of_the_right_length_from_its_api(self):
        yt = self.answer([
            {'videoId': None, 'title': 'Get Lucky'},
            {'videoId': 'aaaaaaaaaaa', 'title': 'Get Lucky (Live)', 'duration_seconds': 248},
            {'videoId': 'bbbbbbbbbbb', 'title': 'Get Lucky', 'duration_seconds': 369},
            {'videoId': 'ccccccccccc', 'title': 'Get Lucky (Radio Edit)', 'duration_seconds': 250},
        ])
        self.assertEqual(fetch.find(SONG), ('youtube', 'https://music.youtube.com/watch?v=ccccccccccc'))
        # By the first artist, and nothing else asked
        self.assertEqual(yt.asked, [('Daft Punk Get Lucky', 'songs')])
        self.assertEqual(self.listed, [])

    def test_only_the_first_few_are_weighed(self):
        self.answer([{'videoId': f'{n}' * 11, 'title': 'Get Lucky', 'duration_seconds': 369} for n in range(1, 6)] + [
            {'videoId': 'ccccccccccc', 'title': 'Get Lucky', 'duration_seconds': 248},
        ])
        self.assertEqual(fetch.find(SONG), (None, None))
        # Its page isn't read again for the same songs: YouTube and SoundCloud are searched instead
        self.assertEqual(self.listed, ['ytsearch5:Daft Punk - Get Lucky audio', 'scsearch5:Daft Punk Get Lucky'])

    def test_its_page_when_the_api_fails_or_answers_nothing(self):
        for found, error in [(None, RuntimeError('YouTube Music changed')), ([], None)]:
            self.listed = []
            self.answer(found, error)
            fetch.find_listed = lambda song, words: self.listed.append(words) or 'https://music.youtube.com/watch?v=ddddddddddd'
            self.assertEqual(fetch.find(SONG), ('youtube', 'https://music.youtube.com/watch?v=ddddddddddd'))
            self.assertEqual(self.listed, ['Daft Punk Get Lucky'])


def music_song(video, title, seconds, artists=(), album=None):
    """One of YouTube Music's song results, as ytmusicapi gives it"""
    return {'videoId': video * 11, 'title': title, 'duration_seconds': seconds, 'artists': [{'name': a} for a in artists], 'album': {'name': album} if album else None}


def music_pick(found, song):
    url = fetch.from_music(found, song)
    return url and url[-1]


class Weighing(unittest.TestCase):
    """Which of YouTube Music's songs a Spotify song is played from"""

    MAGMA = {'artist': 'Arcade Player', 'title': "Bowser's Magma Mountain (Mario Party)", 'durationMs': 96000}

    def test_the_songs_own_artist_beats_an_earlier_one_of_the_right_length(self):
        found = [music_song('a', "Bowser's Magma Mountain", 95, ['Anime your Music']), music_song('b', "Bowser's Magma Mountain", 97, ['Arcade Player'])]
        self.assertEqual(music_pick(found, self.MAGMA), 'b')
        # Without it, another artist's recording of the song still plays
        self.assertEqual(music_pick(found[:1], self.MAGMA), 'a')

    def test_the_artist_and_name_allow_an_album_versions_length(self):
        found = [music_song('a', 'Get Lucky', 258, ['Daft Punk', 'Pharrell Williams'])]
        self.assertEqual(music_pick(found, SONG), 'a')
        # Another artist's needs the length within 5 s
        self.assertIsNone(music_pick([music_song('a', 'Get Lucky', 258, ['Someone Else'])], SONG))
        self.assertEqual(music_pick([music_song('a', 'Get Lucky', 252, ['Someone Else'])], SONG), 'a')

    def test_the_length_alone_isnt_enough(self):
        self.assertIsNone(music_pick([music_song('a', 'Magma Burning', 96, ['Someone Else'])], self.MAGMA))
        # Nor the artist's other song of the same length: seen live, "Got It?" was about to play "Victory Fanfare"
        self.assertIsNone(music_pick([music_song('a', 'Victory Fanfare', 50, ['Anime your Music'])], {'artist': 'Anime your Music', 'title': 'Got It?', 'durationMs': 50000}))

    def test_a_title_in_another_script_by_the_artist(self):
        song = {'artist': 'Kenshi Yonezu', 'title': 'Lemon', 'durationMs': 255000}
        self.assertEqual(music_pick([music_song('a', 'レモン', 256, ['Kenshi Yonezu'])], song), 'a')
        self.assertIsNone(music_pick([music_song('a', 'レモン', 256, ['Someone Else'])], song))

    def test_only_the_artists_whole_name_counts(self):
        tyler = {'artist': 'Tyler, The Creator', 'title': 'See You Again', 'durationMs': 180000}
        self.assertTrue(fetch.by_artist(['Tyler, The Creator'], tyler))
        self.assertTrue(fetch.by_artist(['Daft Punk - Topic'], SONG))
        self.assertTrue(fetch.by_artist(['Pharrell Williams'], SONG))
        self.assertFalse(fetch.by_artist(['Bonnie Tyler'], tyler))
        self.assertFalse(fetch.by_artist(['Daft Punk Lyrics HD'], SONG))

    def test_the_album_settles_which_recording(self):
        song = {**SONG, 'album': 'Random Access Memories'}
        found = [music_song('a', 'Get Lucky', 248, ['Daft Punk'], 'Get Lucky (Remixes)'), music_song('b', 'Get Lucky', 249, ['Daft Punk'], 'Random Access Memories')]
        self.assertEqual(music_pick(found, song), 'b')
        self.assertEqual(music_pick(found, SONG), 'a', 'without an album, the first')


MARIO = {'artist': 'Arcade Player', 'title': "Let's Go Lightly (Mario Party)", 'durationMs': 89000}


class Names(unittest.TestCase):
    def test_a_result_must_name_the_song(self):
        self.assertTrue(fetch.names_song("Mario Party 1 OST - Let's Go Lightly", "Let's Go Lightly (Mario Party)"))
        self.assertTrue(fetch.names_song('Mario Party - Wide, Wide Ocean [Minigame Tune]', 'The Wide, Wide Ocean (Mario Party)'))
        self.assertTrue(fetch.names_song('Simon & Garfunkel - Bridge Over Troubled Water', 'Bridge over Troubled Water'))
        self.assertTrue(fetch.names_song('Up and Down', 'Up & Down (feat. Someone)'))
        # Only as long as the song: seen picked for a Mario Party playlist
        self.assertFalse(fetch.names_song('Time After Time (From "McDonald\'s Christmas Advert 2021") (16-Bit Mabel Emulation)', 'Duel Time!'))
        self.assertFalse(fetch.names_song('Kirameki Wacci [Music Box] (Anime Your Lie In April ED)', 'Panic'))

    def test_spellings_and_spotifys_endings_dont_count(self):
        self.assertTrue(fetch.names_song('Queen – Bohemian Rhapsody (Official Video Remastered)', 'Bohemian Rhapsody - Remastered 2011'))
        self.assertTrue(fetch.names_song('Mr Brightside - Radio', 'Mr. Brightside - Radio Edit'))
        self.assertTrue(fetch.names_song('Dont Stop Me Now', "Don't Stop Me Now"))
        self.assertTrue(fetch.names_song('Cafe del Mar', 'Café del Mar'))
        # A long name may be a word short, a short one not
        self.assertTrue(fetch.names_song('Bridge Over Troubled Waters', 'Bridge over Troubled Water'))
        self.assertFalse(fetch.names_song('Everyone a Super Star', "Everyone's a Super Star (Credits Theme)"))
        # A name in another script is matched by its length alone, as an upload may be romanised
        self.assertTrue(fetch.names_song('Yoru ni Kakeru', '夜に駆ける'))

    def test_a_title_all_in_brackets_keeps_its_words(self):
        self.assertEqual(fetch.name_words('(Intro)'), ['intro'])

    def test_search_results_that_dont_name_it_are_passed_over(self):
        entries = [
            {'title': 'Something Else Entirely', 'duration': 89, 'url': 'https://soundcloud.com/a/wrong'},
            {'title': "Mario Party 1 OST - Let's Go Lightly", 'duration': 90, 'url': 'https://soundcloud.com/a/right'},
        ]
        self.assertEqual(fetch.pick_listed(entries, MARIO)['url'], 'https://soundcloud.com/a/right')

    def test_the_artists_own_upload_goes_first(self):
        entries = [
            {'title': "Let's Go Lightly", 'duration': 89, 'url': 'https://www.youtube.com/watch?v=aaaaaaaaaaa', 'channel': 'Someone'},
            {'title': "Let's Go Lightly", 'duration': 89, 'url': 'https://www.youtube.com/watch?v=bbbbbbbbbbb', 'channel': 'Arcade Player - Topic'},
        ]
        self.assertEqual(fetch.pick_listed(entries, MARIO)['url'][-1], 'b')


class Candidates(unittest.TestCase):
    """A song's uploads in order, and SoundCloud's locked ones passed over"""

    def setUp(self):
        self.saved = fetch.music_songs, fetch.listed, fetch.locked, fetch.download, fetch.find_listed
        fetch.find_listed = lambda song, words: None
        fetch.music_songs = lambda words: [{'videoId': 'aaaaaaaaaaa', 'title': 'Something Else', 'duration_seconds': 200}]
        self.results = {
            'ytsearch5': [],
            'scsearch5': [
                {'title': "Let's Go Lightly", 'duration': 89, 'url': 'https://soundcloud.com/a/locked'},
                {'title': "Mario Party - Let's Go Lightly", 'duration': 88, 'url': 'https://soundcloud.com/a/open'},
            ],
        }
        fetch.listed = lambda query, count=5: self.results[query.split(':')[0]]
        fetch.locked = lambda url: url.endswith('/locked')

    def tearDown(self):
        fetch.music_songs, fetch.listed, fetch.locked, fetch.download, fetch.find_listed = self.saved

    def test_match_passes_over_a_locked_track(self):
        self.assertEqual(fetch.answer({**MARIO, 'match': True}), {'source': 'soundcloud', 'url': 'https://soundcloud.com/a/open'})

    def test_match_says_missing_when_nothing_names_it(self):
        self.results['scsearch5'] = [{'title': 'Panic', 'duration': 89, 'url': 'https://soundcloud.com/a/x'}]
        self.assertTrue(fetch.answer({**MARIO, 'match': True}).get('missing'))

    def test_without_youtube_musics_answer_it_isnt_said_to_be_missing(self):
        fetch.music_songs = lambda words: None
        self.results['scsearch5'] = []
        answer = fetch.answer({**MARIO, 'match': True})
        self.assertIn('error', answer)
        self.assertNotIn('missing', answer)
        # Found elsewhere, it's found all the same
        self.results['scsearch5'] = [{'title': "Let's Go Lightly", 'duration': 89, 'url': 'https://soundcloud.com/a/open'}]
        self.assertEqual(fetch.answer({**MARIO, 'match': True})['url'], 'https://soundcloud.com/a/open')

    def test_a_download_refused_as_locked_goes_on_to_the_next(self):
        asked = []

        def download(url, folder, longest=None):
            asked.append(url)
            if url.endswith('/locked'):
                raise RuntimeError('ERROR: [soundcloud] 1174506418: This video is DRM protected')
            return {'webpage_url': url, 'title': 'Lightly', 'duration': 88}, f'{folder}/soundcloud-1.mp3'

        fetch.download = download
        got = fetch.answer({**MARIO, 'dir': '/data/audio'})
        self.assertEqual(asked, ['https://soundcloud.com/a/locked', 'https://soundcloud.com/a/open'])
        self.assertEqual((got['source'], got['file']), ('soundcloud', 'soundcloud-1.mp3'))

    def test_other_download_errors_arent_passed_over(self):
        def download(url, folder, longest=None):
            raise RuntimeError('Sign in to confirm your age')

        fetch.download = download
        with self.assertRaisesRegex(RuntimeError, 'confirm your age'):
            fetch.answer({**MARIO, 'dir': '/data/audio'})


class FakeYDL:
    """Stands in for yt-dlp, failing with what `fails` says for the options it's given"""

    made = []
    fails = None

    def __init__(self, options):
        self.options = options
        FakeYDL.made.append(options)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def extract_info(self, url, download):
        problem = FakeYDL.fails and FakeYDL.fails(self.options)
        if problem == 'too long':
            return {'id': 'x'}
        if problem:
            raise RuntimeError(problem)
        return {'id': 'x', 'requested_downloads': [{'filepath': '/data/audio/youtube-x.webm'}]}


class Download(unittest.TestCase):
    def setUp(self):
        self.saved = fetch.ydl
        fetch.ydl = FakeYDL
        FakeYDL.made = []
        FakeYDL.fails = None

    def tearDown(self):
        fetch.ydl = self.saved

    def clients(self):
        return [o.get('extractor_args', {}).get('youtube', {}).get('player_client') for o in FakeYDL.made]

    def test_youtube_with_the_quick_client(self):
        info, path = fetch.download('https://music.youtube.com/watch?v=ccccccccccc', '/data/audio')
        self.assertEqual(path, '/data/audio/youtube-x.webm')
        self.assertEqual(self.clients(), [['visionos']])

    def test_the_usual_clients_when_the_quick_one_fails(self):
        FakeYDL.fails = lambda o: 'extractor_args' in o and 'Requested format is not available'
        info, path = fetch.download('https://www.youtube.com/watch?v=ccccccccccc', '/data/audio')
        self.assertEqual(path, '/data/audio/youtube-x.webm')
        self.assertEqual(self.clients(), [['visionos'], None])
        # Started over, not carried on from the quick client's part
        self.assertIs(FakeYDL.made[1]['continuedl'], False)

    def test_too_long_is_not_asked_again(self):
        FakeYDL.fails = lambda o: 'too long'
        with self.assertRaises(fetch.TooLong):
            fetch.download('https://www.youtube.com/watch?v=ccccccccccc', '/data/audio')
        self.assertEqual(len(FakeYDL.made), 1)

    def test_soundcloud_as_before(self):
        fetch.download('https://soundcloud.com/someone/some-song', '/data/audio')
        self.assertEqual(self.clients(), [None])

    def test_both_failing_says_why(self):
        FakeYDL.fails = lambda o: 'Sign in to confirm your age'
        with self.assertRaisesRegex(RuntimeError, 'confirm your age'):
            fetch.download('https://www.youtube.com/watch?v=ccccccccccc', '/data/audio')
        self.assertEqual(len(FakeYDL.made), 2)

    def test_a_video_thats_gone_is_not_asked_again(self):
        FakeYDL.fails = lambda o: 'ERROR: [youtube] ccccccccccc: Video unavailable. This video has been removed by the uploader'
        with self.assertRaisesRegex(RuntimeError, 'Video unavailable'):
            fetch.download('https://www.youtube.com/watch?v=ccccccccccc', '/data/audio')
        self.assertEqual(len(FakeYDL.made), 1)


class FakeInfo:
    """Stands in for yt-dlp reading what a link is, answering with `info`"""

    info = {}

    def __init__(self, options=None):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *_):
        return False

    def extract_info(self, url, download=False, process=True):
        return FakeInfo.info


class WholeAlbums(unittest.TestCase):
    def setUp(self):
        self.saved = fetch.ydl
        fetch.ydl = FakeInfo

    def tearDown(self):
        fetch.ydl = self.saved

    def test_a_link_can_be_up_to_an_hour(self):
        FakeInfo.info = {'title': 'Reality Awaits (Full Album)', 'uploader': 'veridiz', 'duration': 2535}
        self.assertEqual(fetch.lookup('https://www.youtube.com/watch?v=ccccccccccc', 1)['durationMs'], 2535000)
        FakeInfo.info = {'title': 'A Very Long Mix', 'duration': 61 * 60}
        self.assertEqual(fetch.lookup('https://www.youtube.com/watch?v=ccccccccccc', 1), {'error': 'That’s over 60 minutes long.', 'missing': True})

    def test_searches_and_matches_still_pass_over_anything_past_20_minutes(self):
        self.assertEqual(fetch.LONGEST, 20 * 60)
        made = []
        saved = fetch.download
        fetch.download = lambda url, folder, longest=fetch.LONGEST_LINK: made.append(longest) or ({'title': 'x'}, '/data/audio/youtube-x.webm')
        saved_candidates = fetch.candidates
        fetch.candidates = lambda song: iter([('youtube', 'https://www.youtube.com/watch?v=ccccccccccc')])
        try:
            fetch.fetch_song({'title': 'Song', 'artist': 'Band', 'durationMs': 200000}, '/data/audio')
        finally:
            fetch.download = saved
            fetch.candidates = saved_candidates
        self.assertEqual(made, [fetch.LONGEST])

    def test_chapters_come_with_what_a_link_is(self):
        info = {'title': 'Album', 'duration': 600, 'chapters': [{'title': 'One', 'start_time': 0, 'end_time': 300}, {'title': ' ', 'start_time': 300.4, 'end_time': 600}]}
        self.assertEqual(fetch.about(info, 'https://www.youtube.com/watch?v=ccccccccccc')['chapters'], [{'title': 'One', 'startMs': 0}, {'title': 'Part 2', 'startMs': 300400}])

    def test_one_chapter_or_none_is_no_chapters(self):
        self.assertIsNone(fetch.chapters_of({'chapters': [{'title': 'Whole thing', 'start_time': 0}]}))
        self.assertIsNone(fetch.chapters_of({}))


if __name__ == '__main__':
    unittest.main()
