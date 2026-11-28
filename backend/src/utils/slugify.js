// "C++" -> "c-plus-plus", "Data Structures & Algorithms" -> "data-structures-algorithms"
module.exports = (text) =>
  String(text)
    .toLowerCase()
    .replace(/\+/g, ' plus ')
    .replace(/#/g, ' sharp ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
