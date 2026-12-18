package com.example;

import java.util.ArrayList;
import java.util.List;

public class Bar {
    private final List<String> items = new ArrayList<>();

    public int process(String input) {
        helper(input);
        int len = input.length();
        internal(len);
        return len;
    }

    private void helper(String s) {
        this.items.add(s);
    }

    private void internal(int n) {
        if (n > 10) {
            this.items.clear();
        }
    }

    public static String describe() {
        return "Bar with usage example";
    }
}
