import Foundation
import Testing

@MainActor
@Suite struct ChatMarkdownTests {
    @Test func ordinaryLineBreaksStayVisibleInTheBubble() throws {
        let blocks = ChatMarkdown.blocks("First line\nSecond line\r\nThird line")
        try #require(blocks.count == 1)
        guard case .paragraph(let paragraph) = blocks[0] else {
            Issue.record("Expected a paragraph")
            return
        }
        #expect(String(paragraph.characters) == "First line\nSecond line\nThird line")
        #expect(ProseText.plainText(blocks) == "First line\nSecond line\nThird line")
    }

    @Test func softAndHardBreaksKeepInlineFormattingAndParagraphs() throws {
        let blocks = ChatMarkdown.blocks("First\n**bold** and [link](https://example.com)  \nHard break\n\nNext paragraph")
        try #require(blocks.count == 2)
        guard case .paragraph(let first) = blocks[0], case .paragraph(let second) = blocks[1] else {
            Issue.record("Expected two paragraphs")
            return
        }
        #expect(String(first.characters) == "First\nbold and link\nHard break")
        #expect(String(second.characters) == "Next paragraph")
        #expect(first.runs.contains { $0.inlinePresentationIntent?.contains(.stronglyEmphasized) == true })
        #expect(first.runs.contains { $0.link?.absoluteString == "https://example.com" })
    }

    @Test func quotedLinesStaySeparateAndFencedCodeStaysLiteral() throws {
        let blocks = ChatMarkdown.blocks("> Quoted\n> continuation\n\n```text\na\n  b\n```")
        try #require(blocks.count == 2)
        guard case .quote(let quote) = blocks[0], case .paragraph(let paragraph)? = quote.first,
              case .code(let language, let code) = blocks[1] else {
            Issue.record("Expected a quote followed by fenced code")
            return
        }
        #expect(String(paragraph.characters) == "Quoted\ncontinuation")
        #expect(language == "text")
        #expect(code == "a\n  b")
    }
}
