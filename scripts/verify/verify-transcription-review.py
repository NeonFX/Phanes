"""Regressions for the local Portuguese acronym review, without loading a model."""

import pathlib
import sys
import unittest

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parents[2]))
from transcribe_json import review_acronyms


def word(text, start, end, probability=0.95):
    return {'word': text, 'start': start, 'end': end, 'probability': probability}


class AcronymReviewTests(unittest.TestCase):
    def review(self, original, heard, language='pt'):
        result = {'language': language, 'segments': [{'text': '', 'words': original}]}
        review_acronyms([0] * 30, result, lambda _: {'segments': [{'words': heard}]}, sr=2)
        return result, result['segments'][0]['words']

    def test_restores_a_word_swallowed_by_an_acronym(self):
        left = word('jogando', 1, 1.3)
        right = word('nunca', 1.72, 1.8)
        heard = [left, word('GTA', 1.3, 1.46, 0.28), word('que', 1.46, 1.68, 0.79), right]
        result, reviewed = self.review([left, word('GTEC', 1.3, 1.7, 0.45), right], heard)
        self.assertEqual(result['segments'][0]['text'], 'jogando GTA que nunca')
        self.assertEqual(reviewed, heard)

    def test_retimes_a_connector_already_in_the_transcript(self):
        left = word('jogando', 1, 1.3)
        right = word('nunca', 1.72, 1.8)
        heard = [left, word('GTA', 1.3, 1.46, 0.28), word('que', 1.46, 1.68, 0.79), right]
        _, reviewed = self.review([left, word('GTEC', 1.3, 1.62, 0.45), word('que', 1.62, 1.72, 0.22), right], heard)
        self.assertEqual(reviewed, heard)

    def test_single_acronym_preserves_punctuation(self):
        left, right = word('em', 1, 1.25), word('agora', 1.6, 1.8)
        _, reviewed = self.review([left, word('GTEC,', 1.25, 1.5, 0.84), right],
                                  [left, word('GTA', 1.25, 1.48), right])
        self.assertEqual(reviewed, [left, word('GTA,', 1.25, 1.48), right])

    def test_keeps_acronyms_without_matching_context(self):
        original = [word('jogando', 1, 1.3), word('GTEC', 1.3, 1.6, 0.94), word('hoje', 1.6, 1.8)]
        _, reviewed = self.review(original, [original[0], word('GTA', 1.3, 1.6), word('às', 1.6, 1.8)])
        self.assertEqual(reviewed, original)

    def test_other_languages_skip_the_review(self):
        original = [word('playing', 1, 1.3), word('GTEC', 1.3, 1.6), word('today', 1.6, 1.8)]
        result, reviewed = self.review(original, [], language='en')
        self.assertNotIn('acronymReview', result)
        self.assertEqual(reviewed, original)


if __name__ == '__main__':
    unittest.main()
