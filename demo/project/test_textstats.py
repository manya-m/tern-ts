import unittest

from textstats import top_words, word_count


class TestTextStats(unittest.TestCase):
    def test_word_count_ignores_extra_spaces(self):
        self.assertEqual(word_count("  the quick   brown fox \n"), 4)

    def test_top_words_most_common_first(self):
        text = "The cat sat. The cat ran! The dog sat."
        self.assertEqual(top_words(text, 2), [("the", 3), ("cat", 2)])


if __name__ == "__main__":
    unittest.main()
